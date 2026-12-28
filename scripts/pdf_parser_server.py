"""Trust Boundary 4a + 4b: Isolated PDF & Image Parser HTTP Service (PR A2).

Security invariants (Hardened Option 2B):
  - Holds ZERO Supabase DB/service keys, ZERO OpenRouter keys, ZERO embeddings keys.
  - Inbound authentication requires constant-time Bearer `GETSTUDY_PDF_PARSER_TOKEN`
    AND (when configured) strict Vercel RS256 OIDC (`x-vercel-trusted-oidc-idp-token` ONLY;
    never falls back to ambient `x-vercel-oidc-token`).
  - Stage 4a (Restricted Downloader): validates single-object signed URL against exact
    `GETSTUDY_ALLOWED_SUPABASE_STORAGE_HOST`, `/storage/v1/object/sign/study-documents/...`,
    zero redirects, streaming byte cap (`MAX_FILE_BYTES`) independent of `Content-Length`,
    and redacts signed URLs from ALL logs, exceptions, and HTTP responses.
  - Downloads the PDF ONCE per request (no re-download/re-decode per chunk).
  - Stage 4b (Isolated Decoder): spawns `pdf_decode_launcher.py` -> `extract_document.py`
    in a fresh process group with completely stripped minimal env (zero secrets), bounded
    concurrency, hard wall-clock deadline with full process-group kill (`os.killpg`),
    strict `read_passages` / `read_ocr_probe` validation, and `< 4.2 MB` response cap
    with gzip negotiation so payloads stay below Vercel's 4.5 MB limit.
"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import os
import posixpath
from queue import Empty, Queue
import re
import signal
import subprocess
import sys
import tempfile
from threading import Thread
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlparse
from urllib.request import Request, build_opener

from fastapi import FastAPI, HTTPException, Request as FastAPIRequest
from fastapi.responses import JSONResponse, Response

from document_http import RejectRedirects
from document_types import IMAGE_FORMATS, MAX_FILE_BYTES, PDF_MIME
from parser_sandbox import PdfContentError, read_ocr_probe, read_passages
from vercel_oidc_auth import (
    OidcAuthError,
    VercelOidcVerifier,
    extract_caller_oidc_token,
    parse_vercel_oidc_config,
)

import hmac

MAX_REQUEST_BODY_BYTES = 2_500_000
MAX_RESPONSE_BYTES = 4_200_000  # Strictly below Vercel's 4.5 MB limit
DEFAULT_DECODE_TIMEOUT_SECONDS = 90.0
DEFAULT_DOWNLOAD_TIMEOUT_SECONDS = 25.0
DEFAULT_MAX_CONCURRENT_PARSES = 2
MIN_TOKEN_LENGTH = 24

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_HOST_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,252}[a-z0-9]$")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost"})
_SIGNED_OBJECT_PREFIX = "/storage/v1/object/sign/study-documents/"
_MINIMAL_DECODER_ENV_KEYS = frozenset({
    "SYSTEMROOT",
    "WINDIR",
    "PATH",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "TESSDATA_PREFIX",
    "GETSTUDY_OCR_LANGS",
})


def _validate_bearer_token(token: str | None, name: str) -> str:
    if (
        not isinstance(token, str)
        or len(token) < MIN_TOKEN_LENGTH
        or token != token.strip()
        or not token.isascii()
        or not token.isprintable()
    ):
        raise ValueError(f"{name} must be >= {MIN_TOKEN_LENGTH} printable ASCII characters")
    return token


def validate_parser_signed_url(
    url: str,
    *,
    allowed_host: str,
    allow_loopback: bool = False,
) -> str:
    """Strictly validate a Supabase Storage single-object signed URL (Stage 4a)."""
    if not isinstance(url, str) or not url or len(url) > 4096 or _CONTROL_RE.search(url):
        raise ValueError("invalid_signed_url")
    parsed = urlparse(url)
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("signed_url_credentials_forbidden")
    if parsed.fragment:
        raise ValueError("signed_url_fragment_forbidden")

    host = (parsed.hostname or "").lower()
    expected_host = (allowed_host or "").strip().lower()
    if not host or not expected_host:
        raise ValueError("signed_url_host_required")

    if parsed.scheme == "http":
        if not allow_loopback or host not in _LOOPBACK_HOSTS:
            raise ValueError("signed_url_https_required")
    elif parsed.scheme != "https":
        raise ValueError("signed_url_scheme_forbidden")
    else:
        if parsed.port not in (None, 443):
            raise ValueError("signed_url_port_forbidden")

    if host != expected_host:
        raise ValueError("signed_url_host_mismatch")

    decoded_path = unquote(parsed.path)
    if "\\" in parsed.path or "\\" in decoded_path:
        raise ValueError("signed_url_traversal_forbidden")
    if any(seg in (".", "..") for seg in parsed.path.split("/")) or any(
        seg in (".", "..") for seg in decoded_path.split("/")
    ):
        raise ValueError("signed_url_traversal_forbidden")
    normalized_path = posixpath.normpath(decoded_path)
    if not parsed.path.startswith(_SIGNED_OBJECT_PREFIX) or not normalized_path.startswith(_SIGNED_OBJECT_PREFIX):
        raise ValueError("signed_url_path_forbidden")
    if len(normalized_path) <= len(_SIGNED_OBJECT_PREFIX):
        raise ValueError("signed_url_object_missing")
    if "token=" not in (parsed.query or ""):
        raise ValueError("signed_url_token_missing")
    return url


def download_signed_object_bounded(
    signed_url: str,
    *,
    allowed_host: str,
    allow_loopback: bool = False,
    max_bytes: int = MAX_FILE_BYTES,
    timeout_seconds: float = DEFAULT_DOWNLOAD_TIMEOUT_SECONDS,
) -> tuple[bytes, str]:
    """Stream-download a single signed storage object with hard byte cap and zero redirects.

    NEVER includes `signed_url` in raised exceptions.
    """
    validated_url = validate_parser_signed_url(
        signed_url,
        allowed_host=allowed_host,
        allow_loopback=allow_loopback,
    )
    req = Request(validated_url, headers={"Accept": "*/*", "User-Agent": "GetStudy-PDF-Parser/1"}, method="GET")
    opener = build_opener(RejectRedirects())
    hasher = hashlib.sha256()
    chunks: list[bytes] = []
    total = 0
    try:
        with opener.open(req, timeout=timeout_seconds) as resp:
            if getattr(resp, "status", 200) != 200:
                raise RuntimeError("storage_download_http_error")
            while True:
                block = resp.read(65_536)
                if not block:
                    break
                total += len(block)
                if total > max_bytes:
                    raise PdfContentError("document_exceeds_size_limit")
                hasher.update(block)
                chunks.append(block)
    except PdfContentError:
        raise
    except HTTPError as exc:
        code = int(getattr(exc, "code", 0) or 0)
        exc.close()
        if code in (400, 401, 403, 404):
            raise FileNotFoundError(f"storage_object_unavailable_{code}") from None
        raise RuntimeError(f"storage_download_failed_{code}") from None
    except (URLError, OSError, TimeoutError):
        raise RuntimeError("storage_download_transport_error") from None

    if total == 0:
        raise PdfContentError("empty_document")
    return b"".join(chunks), hasher.hexdigest()


def _build_stripped_decoder_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    source = os.environ if base_env is None else base_env
    clean = {k: v for k, v in source.items() if k.upper() in _MINIMAL_DECODER_ENV_KEYS}
    clean["OMP_THREAD_LIMIT"] = "1"
    clean.setdefault("GETSTUDY_OCR_LANGS", "eng+fra+ara")
    return clean


_PDF_DECODER_ERROR_RULES: tuple[tuple[str, str], ...] = (
    ("unsupported chained filter", "pdf_chained_filter"),
    ("filter chain exceeds", "pdf_chained_filter"),
    ("decompression safety limit", "pdf_decompression_limit"),
    ("decompressed size exceeds", "pdf_decompression_limit"),
    ("stream count exceeds", "pdf_stream_limit"),
    ("high-risk filter", "pdf_high_risk_filter"),
    ("flatedecode stream is corrupt", "pdf_flate_corrupt"),
    ("ascii85decode stream is corrupt", "pdf_ascii_filter_corrupt"),
    ("asciihexdecode stream is corrupt", "pdf_ascii_filter_corrupt"),
    ("500-page indexing limit", "pdf_page_limit"),
    ("text indexing limit", "pdf_text_limit"),
    ("ocr page limit", "pdf_ocr_limit"),
    ("ocr time budget", "pdf_ocr_limit"),
    ("megapixel", "pdf_image_limit"),
    ("pixel limit", "pdf_image_limit"),
    ("password", "pdf_password_protected"),
    ("no extractable text", "pdf_no_extractable_text"),
)


def classify_pdf_decoder_error(raw_stderr: str) -> str:
    """Map bounded decoder stderr to a closed allowlist of zero-PII diagnostic subcodes."""
    lowered = (raw_stderr or "").lower()
    for needle, code in _PDF_DECODER_ERROR_RULES:
        if needle in lowered:
            return code
    return "pdf_unreadable"


def _kill_process_tree(proc: subprocess.Popen[bytes]) -> None:
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


def run_isolated_decoder(
    file_bytes: bytes,
    mime_type: str,
    *,
    mode: str = "extract",
    include_pages: bool = True,
    include_ocr_artifacts: bool = False,
    ocr_cache: dict[str, str] | None = None,
    timeout_seconds: float = DEFAULT_DECODE_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Run Stage 4b decoding inside a secretless subprocess group via `pdf_decode_launcher.py`."""
    if mime_type != PDF_MIME and mime_type not in IMAGE_FORMATS:
        raise PdfContentError("unsupported_mime_type")
    if mode not in ("extract", "probe_ocr"):
        raise ValueError("invalid_parse_mode")

    script_dir = os.path.dirname(os.path.abspath(__file__))
    launcher = os.path.join(script_dir, "pdf_decode_launcher.py")
    cmd = [sys.executable, "-E", "-s", "-B", launcher, mime_type]
    if mode == "probe_ocr":
        cmd.append("--ocr-probe")
    else:
        if include_pages:
            cmd.append("--with-pages")
        if include_ocr_artifacts:
            cmd.append("--with-ocr-artifacts")

    decoder_env = _build_stripped_decoder_env()

    def _exec(final_cmd: list[str]) -> bytes:
        max_out = 8 * 1024 * 1024
        max_err_tail = 1024
        popen_kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "env": decoder_env,
        }
        if os.name == "posix":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(final_cmd, **popen_kwargs)
        result_q: Queue[bytes | BaseException] = Queue(maxsize=1)
        stderr_tail = bytearray()

        def _read_bounded() -> None:
            try:
                assert proc.stdout is not None
                result_q.put(proc.stdout.read(max_out + 1))
            except BaseException as exc:
                result_q.put(exc)

        def _read_stderr_bounded() -> None:
            try:
                assert proc.stderr is not None
                # Keep a rolling tail buffer so warnings emitted before failure never evict the terminal exception.
                while True:
                    chunk = proc.stderr.read(4096)
                    if not chunk:
                        break
                    if len(chunk) >= max_err_tail:
                        stderr_tail[:] = chunk[-max_err_tail:]
                    else:
                        stderr_tail.extend(chunk)
                        if len(stderr_tail) > max_err_tail:
                            del stderr_tail[:-max_err_tail]
            except BaseException:
                pass

        reader = Thread(target=_read_bounded, daemon=True)
        err_reader = Thread(target=_read_stderr_bounded, daemon=True)
        reader.start()
        err_reader.start()

        def _write_stdin() -> None:
            try:
                assert proc.stdin is not None
                proc.stdin.write(file_bytes)
                proc.stdin.close()
            except OSError:
                pass

        writer = Thread(target=_write_stdin, daemon=True)
        writer.start()

        deadline = time.monotonic() + timeout_seconds
        try:
            remaining = max(0.05, deadline - time.monotonic())
            out_or_err = result_q.get(timeout=remaining)
            if isinstance(out_or_err, BaseException):
                raise RuntimeError("decoder_stdout_read_failed") from out_or_err
            if len(out_or_err) > max_out:
                _kill_process_tree(proc)
                raise PdfContentError("decoder_output_too_large")
            proc.wait(timeout=max(0.5, deadline - time.monotonic()))
            stdout = out_or_err
        except (Empty, subprocess.TimeoutExpired):
            _kill_process_tree(proc)
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass
            raise TimeoutError("decode_timeout") from None
        finally:
            writer.join(timeout=1.0)
            reader.join(timeout=1.0)
            err_reader.join(timeout=1.0)

        if proc.returncode == 2:
            err_text = bytes(stderr_tail).decode("utf-8", errors="replace")
            raise PdfContentError(classify_pdf_decoder_error(err_text))
        if proc.returncode in (-9, 137):
            raise PdfContentError("pdf_memory_limit")
        if proc.returncode != 0:
            raise RuntimeError(f"decoder_failed_{proc.returncode}")
        return stdout

    if ocr_cache and mode == "extract":
        with tempfile.TemporaryDirectory() as tmp_dir:
            cache_path = os.path.join(tmp_dir, "ocr_cache.json")
            with open(cache_path, "wb") as handle:
                handle.write(json.dumps(ocr_cache, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            stdout = _exec([*cmd, "--ocr-cache-file", cache_path])
    else:
        stdout = _exec(cmd)

    if mode == "probe_ocr":
        return read_ocr_probe(stdout, mime_type)
    parsed = read_passages(
        stdout,
        mime_type,
        include_pages=include_pages,
        include_ocr_artifacts=include_ocr_artifacts,
    )
    return parsed if isinstance(parsed, dict) else {"passages": parsed}


def _validate_ocr_cache_payload(raw_cache: Any) -> dict[str, str] | None:
    if raw_cache is None:
        return None
    if not isinstance(raw_cache, dict) or len(raw_cache) > 60:
        raise ValueError("invalid_ocr_cache")
    clean: dict[str, str] = {}
    for k, v in raw_cache.items():
        if not isinstance(k, str) or not _SHA256_RE.match(k):
            raise ValueError("invalid_ocr_cache_key")
        if not isinstance(v, str) or len(v) > 100_000 or "\x00" in v:
            raise ValueError("invalid_ocr_cache_value")
        clean[k] = v
    return clean


def create_parser_app(
    *,
    token: str,
    allowed_storage_host: str,
    allow_loopback_storage: bool = False,
    oidc_verifier: VercelOidcVerifier | None = None,
    downloader=None,
    decoder=None,
    max_concurrent: int = DEFAULT_MAX_CONCURRENT_PARSES,
    decode_timeout_seconds: float = DEFAULT_DECODE_TIMEOUT_SECONDS,
) -> FastAPI:
    expected_token = _validate_bearer_token(token, "GETSTUDY_PDF_PARSER_TOKEN")
    clean_host = (allowed_storage_host or "").strip().lower()
    if not clean_host or (
        not _SAFE_HOST_RE.match(clean_host) and not (allow_loopback_storage and clean_host in _LOOPBACK_HOSTS)
    ):
        raise ValueError("GETSTUDY_ALLOWED_SUPABASE_STORAGE_HOST must be a valid hostname")

    download_fn = downloader or download_signed_object_bounded
    decode_fn = decoder or run_isolated_decoder
    semaphore = asyncio.Semaphore(max(1, min(int(max_concurrent), 4)))

    app = FastAPI(title="GetStudy Isolated PDF Parser", docs_url=None, redoc_url=None, openapi_url=None)

    async def _require_auth(request: FastAPIRequest) -> None:
        auth_header = request.headers.get("authorization") or ""
        expected_header = f"Bearer {expected_token}"
        if not hmac.compare_digest(auth_header.encode("utf-8"), expected_header.encode("utf-8")):
            raise HTTPException(status_code=401, detail="unauthorized")
        if oidc_verifier is not None:
            # Strictly read caller OIDC header (never fallback to ambient x-vercel-oidc-token).
            try:
                idp_token = extract_caller_oidc_token(request.headers)
                await asyncio.to_thread(oidc_verifier.verify, idp_token)
            except OidcAuthError:
                raise HTTPException(status_code=401, detail="unauthorized") from None

    @app.get("/healthz")
    async def healthz() -> JSONResponse:
        if oidc_verifier is not None:
            return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
        return JSONResponse({"ok": True, "service": "pdf-parser"}, headers={"Cache-Control": "no-store"})

    @app.post("/parse")
    async def parse_document(request: FastAPIRequest) -> Response:
        await _require_auth(request)
        raw_body = bytearray()
        async for chunk in request.stream():
            raw_body.extend(chunk)
            if len(raw_body) > MAX_REQUEST_BODY_BYTES:
                return JSONResponse({"error": "payload_too_large"}, status_code=413)
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return JSONResponse({"error": "invalid_json"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"error": "invalid_payload"}, status_code=400)

        signed_url = body.get("signed_url")
        mime_type = body.get("mime_type")
        mode = body.get("mode", "extract")
        include_pages = bool(body.get("include_pages", True))
        include_ocr_artifacts = bool(body.get("include_ocr_artifacts", False))
        try:
            ocr_cache = _validate_ocr_cache_payload(body.get("ocr_cache"))
            validate_parser_signed_url(
                signed_url,
                allowed_host=clean_host,
                allow_loopback=allow_loopback_storage,
            )
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)

        if mime_type != PDF_MIME and mime_type not in IMAGE_FORMATS:
            return JSONResponse({"error": "unsupported_mime_type"}, status_code=400)
        if mode not in ("extract", "probe_ocr"):
            return JSONResponse({"error": "invalid_parse_mode"}, status_code=400)

        async with semaphore:
            try:
                file_bytes, source_sha256 = await asyncio.to_thread(
                    download_fn,
                    signed_url,
                    allowed_host=clean_host,
                    allow_loopback=allow_loopback_storage,
                )
            except FileNotFoundError:
                return JSONResponse({"error": "source_unavailable"}, status_code=404)
            except PdfContentError as exc:
                return JSONResponse({"error": str(exc)}, status_code=422)
            except Exception:
                return JSONResponse({"error": "download_failed"}, status_code=502)

            try:
                decoded = await asyncio.to_thread(
                    decode_fn,
                    file_bytes,
                    mime_type,
                    mode=mode,
                    include_pages=include_pages,
                    include_ocr_artifacts=include_ocr_artifacts,
                    ocr_cache=ocr_cache,
                    timeout_seconds=decode_timeout_seconds,
                )
            except PdfContentError as exc:
                return JSONResponse({"error": str(exc)}, status_code=422)
            except TimeoutError:
                return JSONResponse({"error": "decode_timeout"}, status_code=504)
            except Exception:
                return JSONResponse({"error": "decode_failed"}, status_code=500)

        response_payload = {
            "source_sha256": source_sha256,
            "byte_length": len(file_bytes),
            "mode": mode,
            "result": decoded,
        }
        encoded = json.dumps(response_payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        accept_encoding = (request.headers.get("accept-encoding") or "").lower()
        if "gzip" in accept_encoding:
            compressed = gzip.compress(encoded, compresslevel=6)
            if len(compressed) > MAX_RESPONSE_BYTES:
                return JSONResponse({"error": "response_too_large"}, status_code=413)
            return Response(
                content=compressed,
                status_code=200,
                media_type="application/json",
                headers={"Content-Encoding": "gzip", "Cache-Control": "no-store"},
            )
        if len(encoded) > MAX_RESPONSE_BYTES:
            return JSONResponse({"error": "response_too_large"}, status_code=413)
        return Response(
            content=encoded,
            status_code=200,
            media_type="application/json",
            headers={"Cache-Control": "no-store"},
        )

    return app


def build_app_from_env(env: dict[str, str] | Any = None) -> FastAPI:
    source = os.environ if env is None else env
    oidc_cfg = parse_vercel_oidc_config(source)
    oidc_verifier = VercelOidcVerifier(oidc_cfg) if oidc_cfg is not None else None
    allow_loopback = (source.get("GETSTUDY_ALLOW_LOOPBACK_STORAGE") or "").strip() == "1"
    max_concurrent = int((source.get("GETSTUDY_PARSER_MAX_CONCURRENT") or str(DEFAULT_MAX_CONCURRENT_PARSES)).strip())
    return create_parser_app(
        token=source.get("GETSTUDY_PDF_PARSER_TOKEN") or "",
        allowed_storage_host=source.get("GETSTUDY_ALLOWED_SUPABASE_STORAGE_HOST") or "",
        allow_loopback_storage=allow_loopback,
        oidc_verifier=oidc_verifier,
        max_concurrent=max_concurrent,
    )


def main() -> int:
    import uvicorn

    port = int((os.environ.get("PORT") or "80").strip())
    host = (os.environ.get("HOST") or "0.0.0.0").strip()
    app = build_app_from_env(os.environ)
    uvicorn.run(app, host=host, port=port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
