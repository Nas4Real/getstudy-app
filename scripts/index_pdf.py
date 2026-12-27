import argparse
from datetime import datetime, timezone
from functools import partial
from hashlib import sha256
import http.client
import io
import json
import math
import os
import posixpath
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlparse
from urllib.request import Request, build_opener
from uuid import UUID, uuid4

from document_http import RejectRedirects, supabase_origin
from document_types import MAX_FILE_BYTES, MAX_IMAGE_PIXELS, PDF_MIME
from parser_sandbox import (
    DockerDocumentParser,
    EXTRACTION_TIMEOUT_SECONDS,
    PdfContentError,
    read_ocr_probe,
    read_passages,
)


POLL_SECONDS = 5.0
MAX_BACKOFF_SECONDS = 60.0
HEARTBEAT_INTERVAL_SECONDS = 30.0
MAX_STAGED_BATCH_BYTES = 4_000_000  # Strictly below 4 MB staged RPC limit
MAX_STAGED_PASSAGES_BYTES = 1_900_000  # Strictly below 2 MB passages JSON limit
DEFAULT_LEASE_RENEW_INTERVAL_SECONDS = 45.0
VISION_PAGE_INDEX_EST_MICRO_USD = 250
VISUAL_EMBED_EST_MICRO_USD = 60
VISION_EMBED_MODEL_ID = "nvidia/nemotron-3.5-embed-1b"
VISION_EMBED_DIMS = 2048
E5_MODEL = "intfloat/multilingual-e5-small"
E5_REVISION = "614241f622f53c4eeff9890bdc4f31cfecc418b3"
E5_SPACE = "multilingual-e5-small:v1:384"
MAX_EMBED_PASSAGES_RESPONSE_BYTES = 2_000_000
MAX_OCR_REUSE_LOOKUP_BYTES = 524_288
MAX_EMBEDDING_REUSE_LOOKUP_BYTES = 1_048_576
MAX_OCR_REUSE_BATCH_HASHES = 100
MAX_EMBEDDING_REUSE_BATCH_HASHES = 100
EMBED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def is_page_reuse_enabled(env=None):
    """Default-off feature flag for PR B per-owner incremental OCR & embedding reuse."""
    source = os.environ if env is None else env
    return (source.get("GETSTUDY_PDF_PAGE_REUSE") or "").strip() == "1"


def build_embedding_config_key():
    return f"{E5_MODEL}@{E5_REVISION}|{E5_SPACE}|dims=384|prefix=passage"


def passage_text_sha256(text):
    return sha256(text.encode("utf-8")).hexdigest()


def validate_unit_embedding_384(raw_vec):
    """Validate a 384d finite unit-normalized vector (raises ValueError on corruption)."""
    if not isinstance(raw_vec, list) or len(raw_vec) != 384:
        raise ValueError("Embedding vector dimension mismatch")
    norm_sq = 0.0
    clean = []
    for value in raw_vec:
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            raise ValueError("Non-finite embedding coordinate")
        fval = float(value)
        norm_sq += fval * fval
        clean.append(fval)
    norm = math.sqrt(norm_sq)
    if not 0.95 <= norm <= 1.05:
        raise ValueError("Embedding vector is not unit-normalized")
    return clean


def normalize_image_orientation_upright(image_bytes, *, sandbox=None):
    """Refuses host-supervisor in-process Pillow decoding of untrusted student images (X-c4340a3ec9 / I14).
    Orientation normalization lives strictly inside the isolated parser container (`scripts/extract_document.py`)."""
    if sandbox is None:
        raise RuntimeError(
            "host_in_process_image_decode_forbidden: run normalize_image_orientation_upright inside the isolated parser container"
        )
    if not isinstance(image_bytes, (bytes, bytearray)) or len(image_bytes) == 0:
        raise ValueError("image_bytes must be non-empty bytes")
    if len(image_bytes) > MAX_FILE_BYTES:
        raise ValueError("image_bytes exceeds MAX_FILE_BYTES")
    return sandbox(bytes(image_bytes))


def validate_signed_storage_url(url, allowed_origin):
    """Rejects foreign origins, non-HTTPS remote URLs, credentials, path traversal, or control chars before fetch."""
    if not isinstance(url, str) or not url or _CONTROL_RE.search(url):
        raise ValueError("invalid_signed_url")
    parsed = urlparse(url)
    allowed = urlparse(allowed_origin)
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("signed_url_credentials_forbidden")
    if parsed.fragment:
        raise ValueError("signed_url_fragment_forbidden")
    if parsed.scheme not in ("http", "https"):
        raise ValueError("signed_url_scheme_forbidden")
    if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost"):
        raise ValueError("signed_url_https_required")
    if (parsed.scheme, parsed.netloc) != (allowed.scheme, allowed.netloc):
        raise ValueError("signed_url_origin_mismatch")
    decoded_path = unquote(parsed.path)
    if "\\" in parsed.path or "\\" in decoded_path:
        raise ValueError("signed_url_traversal_forbidden")
    raw_segments = parsed.path.split("/")
    decoded_segments = decoded_path.split("/")
    if any(seg in (".", "..") for seg in raw_segments) or any(seg in (".", "..") for seg in decoded_segments):
        raise ValueError("signed_url_traversal_forbidden")
    normalized_path = posixpath.normpath(decoded_path)
    if not parsed.path.startswith("/storage/v1/object/") or not normalized_path.startswith("/storage/v1/object/"):
        raise ValueError("signed_url_path_forbidden")
    return url


def build_vision_page_index_hooks(
    pages,
    *,
    owner_budget_remaining_micro_usd,
    enable_visual_embeddings=False,
    max_pages=20,
):
    """
    Emits optional gated 1-time Vision Page-Index (`index_only_non_authoritative`) + optional
    2048d visual embedding job intents ONLY for `scan_ocr`/`uncertain` pages under owner budget caps.
    Clean native digital pages emit zero vision indexing jobs.
    """
    if not isinstance(owner_budget_remaining_micro_usd, int) or owner_budget_remaining_micro_usd < 0:
        raise ValueError("owner_budget_remaining_micro_usd must be a non-negative integer")
    remaining = owner_budget_remaining_micro_usd
    hooks = []
    skipped_budget = 0
    for page in pages or []:
        if len(hooks) >= max_pages:
            break
        if not isinstance(page, dict):
            continue
        quality = page.get("quality_state") or page.get("quality") or "native"
        if quality not in ("scan_ocr", "uncertain"):
            continue
        est_cost = VISION_PAGE_INDEX_EST_MICRO_USD + (
            VISUAL_EMBED_EST_MICRO_USD if enable_visual_embeddings else 0
        )
        if remaining < est_cost:
            skipped_budget += 1
            continue
        remaining -= est_cost
        hooks.append({
            "page": int(page.get("page", 0)),
            "quality_state": quality,
            "representation_id": page.get("representation_id"),
            "page_digest": page.get("page_digest"),
            "index_only_non_authoritative": True,
            "visual_embedding_model": VISION_EMBED_MODEL_ID if enable_visual_embeddings else None,
            "visual_embedding_dims": VISION_EMBED_DIMS if enable_visual_embeddings else None,
            "estimated_micro_usd": est_cost,
        })
    return {
        "jobs": hooks,
        "estimated_total_micro_usd": owner_budget_remaining_micro_usd - remaining,
        "remaining_budget_micro_usd": remaining,
        "skipped_due_to_budget": skipped_budget,
    }


def batch_staged_payloads(
    passages,
    embeddings=None,
    *,
    max_batch_bytes=MAX_STAGED_BATCH_BYTES,
    max_passages_bytes=MAX_STAGED_PASSAGES_BYTES,
):
    """
    Splits passages + optional high-dimensional vectors (384d/768d/1536d/2048d) into staged JSON
    batches strictly below `max_batch_bytes` AND `max_passages_bytes`.
    """
    if max_batch_bytes < 4096 or max_batch_bytes > 10_000_000:
        raise ValueError("max_batch_bytes must be between 4096 and 10000000")
    if max_passages_bytes < 4096 or max_passages_bytes > max_batch_bytes:
        max_passages_bytes = min(max_batch_bytes, MAX_STAGED_PASSAGES_BYTES)
    if embeddings is not None and len(embeddings) != len(passages):
        raise ValueError("embeddings length must match passages length")
    if not passages:
        return []

    batches = []
    cur_p = []
    cur_e = [] if embeddings is not None else None
    cur_bytes = 64  # envelope overhead
    cur_p_bytes = 32

    for idx, passage in enumerate(passages):
        p_bytes = len(json.dumps(passage, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        e_bytes = (
            len(json.dumps(embeddings[idx], separators=(",", ":"), allow_nan=False).encode("utf-8"))
            if embeddings is not None
            else 0
        )
        item_bytes = p_bytes + e_bytes + 4
        if item_bytes + 64 > max_batch_bytes or p_bytes + 32 > max_passages_bytes:
            raise ValueError(f"single passage/embedding at index {idx} exceeds max_batch_bytes ({item_bytes})")
        if cur_p and (cur_bytes + item_bytes > max_batch_bytes or cur_p_bytes + p_bytes + 2 > max_passages_bytes):
            batches.append({"passages": cur_p, "embeddings": cur_e, "approx_bytes": cur_bytes})
            cur_p = []
            cur_e = [] if embeddings is not None else None
            cur_bytes = 64
            cur_p_bytes = 32
        cur_p.append(passage)
        if cur_e is not None:
            cur_e.append(embeddings[idx])
        cur_bytes += item_bytes
        cur_p_bytes += p_bytes + 2

    if cur_p:
        batches.append({"passages": cur_p, "embeddings": cur_e, "approx_bytes": cur_bytes})
    return batches


class _JobLeaseRenewer:
    """Renews a PGMQ job lease on a background timer during slow OCR/PDF extraction.

    Deliberately waits `interval_seconds` before the first renewal tick so normal short
    extractions add zero extra RPCs (preserving existing single-job call counts).
    On `PdfLeaseLost`, sets `cancel_event` immediately so the active parser process or
    sandbox container is terminated without wasting compute (C46).
    """

    def __init__(self, indexer, job, interval_seconds=DEFAULT_LEASE_RENEW_INTERVAL_SECONDS):
        self.indexer = indexer
        self.job = job
        self.interval = max(0.01, float(interval_seconds))
        self.lease_lost = False
        self.cancel_event = threading.Event()
        self._stop = threading.Event()
        self._thread = None

    def _run(self):
        while not self._stop.wait(self.interval):
            try:
                self.indexer.renew_job(self.job)
            except PdfLeaseLost:
                self.lease_lost = True
                self.cancel_event.set()
                return
            except (OSError, ValueError) as exc:
                print(f"Transient lease renewal error for job {self.job.get('job_id')}: {exc}", file=sys.stderr, flush=True)

    def __enter__(self):
        if self.job is not None:
            self._thread = threading.Thread(target=self._run, name="pdf-lease-renewer", daemon=True)
            self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
        if self.lease_lost:
            if exc_type is None or exc_type is RuntimeError:
                raise PdfLeaseLost("Lease lost during document extraction")
        return False


def make_worker_id():
    host = _CONTROL_RE.sub("", socket.gethostname() or "worker")[:64] or "worker"
    return f"{host}-{os.getpid()}-{uuid4().hex[:8]}"[:128]


def validate_worker_id(value):
    if not isinstance(value, str) or not (1 <= len(value) <= 128) or _CONTROL_RE.search(value):
        raise ValueError("worker_id must be 1..128 printable characters without control characters")
    return value


def compute_backoff_seconds(consecutive_errors, *, base=POLL_SECONDS, cap=MAX_BACKOFF_SECONDS):
    if consecutive_errors <= 0:
        return float(base)
    exponent = min(int(consecutive_errors) - 1, 6)
    return float(min(cap, base * (2 ** exponent)))


def compute_queue_wait_ms(enqueued_at_iso, *, now_utc=None):
    if not isinstance(enqueued_at_iso, str) or not enqueued_at_iso.strip():
        return None
    try:
        raw = enqueued_at_iso.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        enqueued = datetime.fromisoformat(raw)
        if enqueued.tzinfo is None:
            enqueued = enqueued.replace(tzinfo=timezone.utc)
        now = now_utc or datetime.now(timezone.utc)
        return max(0, int((now - enqueued).total_seconds() * 1000))
    except ValueError:
        return None


_SAFE_WORKER_LOG_KEYS = frozenset({
    "worker_id",
    "correlation_id",
    "job_id",
    "document_id",
    "attempt",
    "retry_total",
    "outcome",
    "queue_wait_ms",
    "process_ms",
    "passage_count",
    "ocr_reuse_hits",
    "embedding_reuse_hits",
    "invalidated_count",
    "error_code",
    "consecutive_errors",
    "previous_consecutive_errors",
    "backoff_seconds",
})
_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


class SupabaseHttpError(ValueError):
    """ValueError subclass preserving the upstream HTTP status code without leaking URLs."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = int(code)


def classify_worker_exception(exc):
    """Maps worker exceptions to strictly bounded zero-PII error codes (never raw URLs/messages)."""
    if isinstance(exc, (HTTPError, SupabaseHttpError)):
        code = getattr(exc, "code", 0) or 0
        if code in (401, 403, 429):
            return f"http_{code}"
        if 400 <= code < 500:
            return "http_4xx"
        if 500 <= code < 600:
            return "http_5xx"
        return "http_error"
    if isinstance(exc, URLError) and isinstance(getattr(exc, "reason", None), (TimeoutError, socket.timeout)):
        return "timeout"
    if isinstance(exc, (TimeoutError, socket.timeout, subprocess.TimeoutExpired)):
        return "timeout"
    if isinstance(exc, OSError):
        return "connection_error"
    if isinstance(exc, ValueError):
        return "invalid_response"
    return "runtime_error"


def classify_worker_outcome(error_code):
    if error_code == "timeout":
        return "timeout"
    if error_code in ("http_401", "http_403", "http_429"):
        return "denied"
    return "unavailable"


def log_worker_event(event, *, stream=None, **fields):
    safe_event = event if isinstance(event, str) and _SAFE_TOKEN_RE.match(event) else "worker_event"
    record = {"ts": datetime.now(timezone.utc).isoformat(), "event": safe_event}
    for key, value in fields.items():
        if value is None or key not in _SAFE_WORKER_LOG_KEYS:
            continue
        if isinstance(value, str):
            cleaned = _CONTROL_RE.sub("", value).strip()
            if not _SAFE_TOKEN_RE.match(cleaned):
                continue
            record[key] = cleaned
        elif isinstance(value, (int, float, bool)):
            record[key] = value
    target = stream if stream is not None else sys.stdout
    print(json.dumps(record, ensure_ascii=False, separators=(",", ":")), file=target, flush=True)


class PdfSourceUnavailable(ValueError):
    pass


class PdfLeaseLost(RuntimeError):
    pass


def parse_embeddings_service_config(env=None):
    """Parse optional Stage 5 ONNX embedding service config for /embed-passages.

    Returns (endpoint_url, token) when configured; returns None to preserve in-process
    local PyTorch fallback / instant rollback when GETSTUDY_EMBEDDINGS_SERVICE_URL is unset.
    """
    source = os.environ if env is None else env
    raw_url = (source.get("GETSTUDY_EMBEDDINGS_SERVICE_URL") or "").strip()
    token = source.get("GETSTUDY_EMBEDDINGS_TOKEN") or ""
    if not raw_url:
        return None
    if len(token) < 24 or not token.isascii() or not token.isprintable() or token != token.strip():
        raise ValueError("GETSTUDY_EMBEDDINGS_TOKEN must be >= 24 printable ASCII characters")
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if not host or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("GETSTUDY_EMBEDDINGS_SERVICE_URL must be a clean origin without credentials or query")
    if parsed.scheme == "http":
        if host not in EMBED_LOOPBACK_HOSTS:
            raise ValueError("Plain HTTP GETSTUDY_EMBEDDINGS_SERVICE_URL is restricted to loopback hosts")
    elif parsed.scheme != "https":
        raise ValueError("GETSTUDY_EMBEDDINGS_SERVICE_URL must use https or loopback http")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    return f"{origin}/embed-passages", token


class RemotePassageEmbedder:
    """Authenticated HTTP client for Stage 5 ONNX /embed-passages service (H16, H17)."""

    def __init__(self, endpoint_url, token, *, timeout_seconds=15.0):
        self.endpoint_url = endpoint_url
        self.token = token
        self.timeout_seconds = max(1.0, min(30.0, float(timeout_seconds)))

    def embed_passages(self, texts):
        if not texts:
            return []
        body = json.dumps({"passages": list(texts)}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
            "X-Request-Deadline-Ms": str(int(self.timeout_seconds * 1000)),
        }
        req = Request(self.endpoint_url, data=body, headers=headers, method="POST")
        opener = build_opener(RejectRedirects())
        with opener.open(req, timeout=self.timeout_seconds) as resp:
            if resp.status != 200:
                raise RuntimeError(f"Embedding service returned HTTP {resp.status}")
            raw = resp.read(MAX_EMBED_PASSAGES_RESPONSE_BYTES + 1)
        if len(raw) > MAX_EMBED_PASSAGES_RESPONSE_BYTES:
            raise RuntimeError("Embedding service response exceeded size limit")
        payload = json.loads(raw.decode("utf-8"))
        if not isinstance(payload, dict):
            raise RuntimeError("Invalid embedding service payload")
        if payload.get("model") != E5_MODEL or payload.get("revision") != E5_REVISION:
            raise RuntimeError("Embedding service model/revision mismatch")
        space = payload.get("space")
        if space is not None and space != E5_SPACE:
            raise RuntimeError("Embedding service space mismatch")
        vectors = payload.get("embeddings")
        if not isinstance(vectors, list) or len(vectors) != len(texts):
            raise RuntimeError("Embedding service batch size mismatch")
        validated = []
        for vec in vectors:
            if not isinstance(vec, list) or len(vec) != 384:
                raise RuntimeError("Embedding vector dimension mismatch")
            norm_sq = 0.0
            clean_vec = []
            for value in vec:
                if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
                    raise RuntimeError("Non-finite embedding coordinate")
                fval = float(value)
                norm_sq += fval * fval
                clean_vec.append(fval)
            norm = math.sqrt(norm_sq)
            if not 0.95 <= norm <= 1.05:
                raise RuntimeError("Embedding vector is not unit-normalized")
            validated.append(clean_vec)
        return validated


def load_embedding_backend(env=None):
    """Select remote ONNX /embed-passages service when configured, else local PyTorch model."""
    remote_cfg = parse_embeddings_service_config(env)
    if remote_cfg is not None:
        endpoint_url, token = remote_cfg
        return RemotePassageEmbedder(endpoint_url, token)
    return load_embedding_model()


def load_embedding_model():
    try:
        import torch
        from sentence_transformers import SentenceTransformer
    except ImportError as exc:
        raise RuntimeError("Semantic indexing requires scripts/pdf-semantic-requirements.txt") from exc
    torch.set_num_threads(2)
    return SentenceTransformer(E5_MODEL, revision=E5_REVISION, device="cpu",
                               trust_remote_code=False, local_files_only=True)


def embed_text(model, texts, prefix):
    if prefix == "passage: " and hasattr(model, "embed_passages"):
        return model.embed_passages(texts)
    vectors = model.encode(
        [prefix + text for text in texts],
        batch_size=16,
        normalize_embeddings=True,
        show_progress_bar=False,
    )
    return vectors.round(7).tolist()


def _run_extract_subprocess(file_bytes, command, *, cancel_event=None):
    parser_env = {name: value for name, value in os.environ.items()
                  if name.upper() in {"SYSTEMROOT", "WINDIR", "PATH", "TMP", "TEMP", "LANG", "LC_ALL",
                                      "TESSDATA_PREFIX", "GETSTUDY_OCR_LANGS"}}
    if cancel_event is None:
        result = subprocess.run(
            command,
            input=file_bytes,
            capture_output=True,
            env=parser_env,
            timeout=EXTRACTION_TIMEOUT_SECONDS,
        )
        returncode, stdout, stderr = result.returncode, result.stdout, result.stderr
    else:
        proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=parser_env,
        )
        stdout_chunks = []
        stderr_chunks = []
        def _feed_and_read():
            try:
                out, err = proc.communicate(input=file_bytes)
                stdout_chunks.append(out)
                stderr_chunks.append(err)
            except OSError:
                pass
        comm = threading.Thread(target=_feed_and_read, daemon=True)
        comm.start()
        deadline = time.monotonic() + EXTRACTION_TIMEOUT_SECONDS
        while comm.is_alive():
            if cancel_event.is_set():
                proc.kill()
                comm.join(timeout=2.0)
                raise PdfLeaseLost("Lease lost during document extraction")
            if time.monotonic() >= deadline:
                proc.kill()
                comm.join(timeout=2.0)
                raise subprocess.TimeoutExpired(command, EXTRACTION_TIMEOUT_SECONDS)
            comm.join(timeout=0.1)
        returncode = proc.returncode
        stdout = stdout_chunks[0] if stdout_chunks else b""
        stderr = stderr_chunks[0] if stderr_chunks else b""

    if returncode == 2:
        raise PdfContentError(stderr.decode("utf-8", errors="replace").strip())
    if returncode != 0:
        message = stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(message or f"Document parser exited with status {returncode}")
    return stdout


def probe_ocr_in_subprocess(file_bytes, mime_type=PDF_MIME, *, cancel_event=None):
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "extract_document.py")
    command = [sys.executable, "-E", "-s", "-B", script, mime_type, "--ocr-probe"]
    stdout = _run_extract_subprocess(file_bytes, command, cancel_event=cancel_event)
    return read_ocr_probe(stdout, mime_type)


def extract_in_subprocess(
    file_bytes,
    mime_type=PDF_MIME,
    *,
    include_pages=False,
    include_ocr_artifacts=False,
    ocr_cache=None,
    cancel_event=None,
):
    # The extraction processes receive file bytes and runtime settings.
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "extract_document.py")
    command = [sys.executable, "-E", "-s", "-B", script, mime_type]
    if include_pages:
        command.append("--with-pages")
    if include_ocr_artifacts:
        command.append("--with-ocr-artifacts")
    if ocr_cache:
        with tempfile.TemporaryDirectory() as cache_dir:
            cache_path = os.path.join(cache_dir, "ocr_cache.json")
            with open(cache_path, "wb") as handle:
                handle.write(json.dumps(ocr_cache, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            stdout = _run_extract_subprocess(
                file_bytes,
                [*command, "--ocr-cache-file", cache_path],
                cancel_event=cancel_event,
            )
    else:
        stdout = _run_extract_subprocess(file_bytes, command, cancel_event=cancel_event)
    return read_passages(
        stdout,
        mime_type,
        include_pages=include_pages,
        include_ocr_artifacts=include_ocr_artifacts,
    )


class SupabaseIndexer:
    def __init__(
        self,
        origin,
        key,
        embedding_model=None,
        *,
        extractor=None,
        lease_renew_interval=DEFAULT_LEASE_RENEW_INTERVAL_SECONDS,
        page_reuse_enabled=None,
    ):
        origin, local = supabase_origin(origin)
        if not key:
            raise ValueError("Set SUPABASE_INDEXER_KEY to the worker's Supabase key")
        if extractor is None:
            parser_image = os.environ.get("GETSTUDY_PARSER_IMAGE")
            if not parser_image and not local:
                raise ValueError("Set GETSTUDY_PARSER_IMAGE for hosted document indexing")
            extractor = (DockerDocumentParser(parser_image, include_pages=True) if parser_image
                         else partial(extract_in_subprocess, include_pages=True))
        self.origin = origin
        self.extract = extractor
        self.embedding_model = embedding_model
        self.lease_renew_interval = lease_renew_interval
        self.page_reuse_enabled = is_page_reuse_enabled() if page_reuse_enabled is None else bool(page_reuse_enabled)
        self.headers = {"apikey": key}
        if not key.startswith("sb_"):
            self.headers["Authorization"] = "Bearer " + key
        self.opener = build_opener(RejectRedirects())

    def request(self, path, *, payload=None, max_bytes=65536, max_payload=2_000_000):
        headers = self.headers.copy()
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
            if len(body) > max_payload:
                raise ValueError("PDF exceeds the indexing request size limit")

        request = Request(self.origin + path, data=body, headers=headers)
        try:
            with self.opener.open(request, timeout=30) as response:
                result = response.read(max_bytes + 1)
        except HTTPError as exc:
            status_code = exc.code
            exc.close()
            raise SupabaseHttpError(
                status_code,
                f"Supabase returned HTTP {status_code} for {request.get_method()} {path}",
            ) from None
        except http.client.HTTPException as exc:
            raise OSError(f"HTTP transport error for {request.get_method()} {path}: {exc}") from None
        if len(result) > max_bytes:
            raise ValueError("Supabase response exceeds the configured size limit")
        return result

    def renew_job(self, job):
        lease_token = job.get("lease_token") if isinstance(job, dict) else None
        if lease_token:
            valid = json.loads(self.request("/rest/v1/rpc/renew_pdf_index_lease", payload={
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
                "p_lease_token": lease_token,
            }))
        else:
            valid = json.loads(self.request("/rest/v1/rpc/renew_pdf_index_job", payload={
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
            }))
        if not valid:
            raise PdfLeaseLost("Lease no longer held")

    def _run_extract(self, file_bytes, mime_type, cancel_event, *, include_ocr_artifacts=False, ocr_cache=None):
        try:
            import inspect
            params = inspect.signature(self.extract).parameters
        except (TypeError, ValueError):
            params = {}
        kwargs = {}
        if cancel_event is not None and "cancel_event" in params:
            kwargs["cancel_event"] = cancel_event
        if include_ocr_artifacts and "include_ocr_artifacts" in params:
            kwargs["include_ocr_artifacts"] = True
        if ocr_cache and "ocr_cache" in params:
            kwargs["ocr_cache"] = ocr_cache
        return self.extract(file_bytes, mime_type, **kwargs)

    def _probe_ocr(self, file_bytes, mime_type, cancel_event):
        if isinstance(self.extract, DockerDocumentParser):
            return self.extract.probe_ocr(file_bytes, mime_type, cancel_event=cancel_event)
        if isinstance(self.extract, partial) and self.extract.func is extract_in_subprocess:
            return probe_ocr_in_subprocess(file_bytes, mime_type, cancel_event=cancel_event)
        if hasattr(self.extract, "probe_ocr") and callable(self.extract.probe_ocr):
            return self.extract.probe_ocr(file_bytes, mime_type, cancel_event=cancel_event)
        return None

    def lookup_ocr_reuse(self, job, ocr_config_key, ocr_input_sha256s, *, max_response_bytes=MAX_OCR_REUSE_LOOKUP_BYTES):
        """Byte-bounded, lease-derived per-owner OCR reuse lookup. Fails open to {} on errors."""
        lease_token = job.get("lease_token") if isinstance(job, dict) else None
        if not lease_token or not ocr_config_key or not ocr_input_sha256s:
            return {}
        unique_hashes = list(dict.fromkeys(h for h in ocr_input_sha256s if isinstance(h, str) and _SHA256_RE.match(h)))
        if not unique_hashes:
            return {}
        results = {}
        for start in range(0, len(unique_hashes), MAX_OCR_REUSE_BATCH_HASHES):
            batch = unique_hashes[start:start + MAX_OCR_REUSE_BATCH_HASHES]
            try:
                rows = json.loads(self.request(
                    "/rest/v1/rpc/lookup_pdf_ocr_reuse_lease",
                    payload={
                        "p_job_id": job["job_id"],
                        "p_attempt": job["attempt"],
                        "p_lease_token": lease_token,
                        "p_ocr_config_key": ocr_config_key,
                        "p_ocr_input_sha256s": batch,
                        "p_max_response_bytes": max_response_bytes,
                    },
                    max_bytes=max_response_bytes + 65536,
                ))
            except (ValueError, OSError):
                continue
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                sha = row.get("ocr_input_sha256")
                text = row.get("ocr_text")
                is_empty = row.get("is_empty")
                src_doc = row.get("source_document_id")
                src_gen = row.get("source_artifact_generation")
                if (
                    not isinstance(sha, str)
                    or not _SHA256_RE.match(sha)
                    or not isinstance(text, str)
                    or "\x00" in text
                    or type(is_empty) is not bool
                    or (is_empty and text != "")
                    or (not is_empty and not text.strip())
                ):
                    continue
                try:
                    src_doc_str = str(UUID(str(src_doc)))
                    src_gen_str = str(UUID(str(src_gen)))
                except (ValueError, TypeError):
                    continue
                results[sha] = {
                    "ocr_text": text,
                    "is_empty": is_empty,
                    "source_document_id": src_doc_str,
                    "source_artifact_generation": src_gen_str,
                }
        return results

    def lookup_embedding_reuse(
        self,
        job,
        embedding_config_key,
        passage_sha256s,
        *,
        max_response_bytes=MAX_EMBEDDING_REUSE_LOOKUP_BYTES,
    ):
        """Byte-bounded, lease-derived per-owner embedding reuse lookup with strict vector validation."""
        lease_token = job.get("lease_token") if isinstance(job, dict) else None
        if not lease_token or not embedding_config_key or not passage_sha256s:
            return {}
        unique_hashes = list(dict.fromkeys(h for h in passage_sha256s if isinstance(h, str) and _SHA256_RE.match(h)))
        if not unique_hashes:
            return {}
        results = {}
        for start in range(0, len(unique_hashes), MAX_EMBEDDING_REUSE_BATCH_HASHES):
            batch = unique_hashes[start:start + MAX_EMBEDDING_REUSE_BATCH_HASHES]
            try:
                rows = json.loads(self.request(
                    "/rest/v1/rpc/lookup_pdf_embedding_reuse_lease",
                    payload={
                        "p_job_id": job["job_id"],
                        "p_attempt": job["attempt"],
                        "p_lease_token": lease_token,
                        "p_embedding_config_key": embedding_config_key,
                        "p_passage_sha256s": batch,
                        "p_max_response_bytes": max_response_bytes,
                    },
                    max_bytes=max_response_bytes + 65536,
                ))
            except (ValueError, OSError):
                continue
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                sha = row.get("passage_sha256")
                emb_json = row.get("embedding_json")
                src_doc = row.get("source_document_id")
                src_gen = row.get("source_artifact_generation")
                if not isinstance(sha, str) or not _SHA256_RE.match(sha) or not isinstance(emb_json, str):
                    continue
                try:
                    vec = validate_unit_embedding_384(json.loads(emb_json))
                    src_doc_str = str(UUID(str(src_doc)))
                    src_gen_str = str(UUID(str(src_gen)))
                except (ValueError, TypeError):
                    continue
                results[sha] = {
                    "embedding": vec,
                    "source_document_id": src_doc_str,
                    "source_artifact_generation": src_gen_str,
                }
        return results

    def _compute_embeddings(self, passages, job, *, reuse_map=None):
        """Compute embeddings, reusing validated cached vectors for hits and embedding only misses."""
        if self.embedding_model is None:
            return None, [], None
        embedding_config_key = build_embedding_config_key()
        hashes = [passage_text_sha256(p["passage"]) for p in passages]
        embeddings = [None] * len(passages)
        miss_indices = []
        used_sources = {}

        for idx, h in enumerate(hashes):
            hit = reuse_map.get(h) if reuse_map else None
            if hit is not None:
                embeddings[idx] = hit["embedding"]
                used_sources[(hit["source_document_id"], hit["source_artifact_generation"])] = True
            else:
                miss_indices.append(idx)

        next_renewal = 0.0
        for first in range(0, len(miss_indices), 16):
            if job and time.monotonic() >= next_renewal:
                self.renew_job(job)
                next_renewal = time.monotonic() + 45
            chunk_indices = miss_indices[first:first + 16]
            chunk_texts = [passages[i]["passage"] for i in chunk_indices]
            chunk_vecs = embed_text(self.embedding_model, chunk_texts, "passage: ")
            for i, vec in zip(chunk_indices, chunk_vecs):
                embeddings[i] = vec

        reused_source_list = [
            {"source_document_id": doc_id, "source_artifact_generation": gen}
            for doc_id, gen in sorted(used_sources.keys())
        ]
        return embeddings, reused_source_list, embedding_config_key

    def _publish_v2(
        self,
        job,
        file_bytes,
        passages,
        pages,
        embeddings,
        *,
        reused_sources,
        ocr_config_key,
        ocr_artifacts,
        embedding_config_key,
    ):
        lease_token = job["lease_token"]
        source_sha256 = sha256(file_bytes).hexdigest()
        passages_bytes = len(json.dumps(passages, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        embeddings_bytes = (
            len(json.dumps(embeddings, separators=(",", ":"), allow_nan=False).encode("utf-8"))
            if embeddings is not None
            else 0
        )
        if passages_bytes > MAX_STAGED_PASSAGES_BYTES or (passages_bytes + embeddings_bytes) > MAX_STAGED_BATCH_BYTES:
            batches = batch_staged_payloads(
                passages,
                embeddings,
                max_batch_bytes=MAX_STAGED_BATCH_BYTES,
                max_passages_bytes=MAX_STAGED_PASSAGES_BYTES,
            )
            for batch_index, batch in enumerate(batches):
                staged = json.loads(self.request(
                    "/rest/v1/rpc/stage_pdf_index_batch_lease",
                    payload={
                        "p_job_id": job["job_id"],
                        "p_attempt": job["attempt"],
                        "p_lease_token": lease_token,
                        "p_batch_index": batch_index,
                        "p_passages": batch["passages"],
                        "p_embeddings": batch["embeddings"],
                    },
                    max_payload=4_500_000,
                ))
                if staged is None:
                    raise PdfLeaseLost("Lease no longer held")
            return json.loads(self.request(
                "/rest/v1/rpc/commit_staged_pdf_evidence_lease_v2",
                payload={
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                    "p_lease_token": lease_token,
                    "p_source_sha256": source_sha256,
                    "p_pages": pages,
                    "p_reused_sources": reused_sources,
                    "p_ocr_config_key": ocr_config_key,
                    "p_ocr_artifacts": ocr_artifacts,
                    "p_embedding_config_key": embedding_config_key,
                },
                max_payload=6_000_000,
            ))

        return json.loads(self.request(
            "/rest/v1/rpc/publish_pdf_evidence_lease_v2",
            payload={
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
                "p_lease_token": lease_token,
                "p_passages": passages,
                "p_embeddings": embeddings,
                "p_source_sha256": source_sha256,
                "p_pages": pages,
                "p_reused_sources": reused_sources,
                "p_ocr_config_key": ocr_config_key,
                "p_ocr_artifacts": ocr_artifacts,
                "p_embedding_config_key": embedding_config_key,
            },
            max_payload=10_000_000,
        ))

    def _index_document_with_reuse(self, document_id, source, file_bytes, job):
        """Incremental OCR + embedding reuse with typed invalidation rejection and fresh fallback outside DB locks."""
        for allow_reuse in (True, False):
            if not allow_reuse:
                # Re-verify lease before performing fresh extraction outside DB transaction.
                self.renew_job(job)

            ocr_reused_sources = {}
            with _JobLeaseRenewer(self, job, interval_seconds=self.lease_renew_interval) as renewer:
                extraction = None
                if allow_reuse:
                    probe = self._probe_ocr(file_bytes, source["mime_type"], renewer.cancel_event)
                    if isinstance(probe, dict) and probe.get("mode") == "complete":
                        extraction = probe
                    elif isinstance(probe, dict) and probe.get("mode") == "needs_ocr":
                        ocr_hashes = [p["ocr_input_sha256"] for p in probe["ocr_pages"]]
                        ocr_hits = self.lookup_ocr_reuse(job, probe["ocr_config_key"], ocr_hashes)
                        ocr_cache = {sha: entry["ocr_text"] for sha, entry in ocr_hits.items()}
                        extraction = self._run_extract(
                            file_bytes,
                            source["mime_type"],
                            renewer.cancel_event,
                            include_ocr_artifacts=True,
                            ocr_cache=ocr_cache or None,
                        )
                        for sha, entry in ocr_hits.items():
                            ocr_reused_sources[(entry["source_document_id"], entry["source_artifact_generation"])] = True
                if extraction is None:
                    extraction = self._run_extract(
                        file_bytes,
                        source["mime_type"],
                        renewer.cancel_event,
                        include_ocr_artifacts=True,
                        ocr_cache=None,
                    )

            if not isinstance(extraction, dict) or "pages" not in extraction:
                raise ValueError("Token-fenced v2 lease publication requires page evidence manifest")

            passages = extraction["passages"]
            pages = extraction["pages"]
            ocr_config_key = extraction.get("ocr_config_key")
            ocr_artifacts = extraction.get("ocr_artifacts") or []
            self.renew_job(job)

            emb_reuse_map = None
            if allow_reuse and self.embedding_model is not None:
                emb_config_key = build_embedding_config_key()
                passage_hashes = [passage_text_sha256(p["passage"]) for p in passages]
                emb_reuse_map = self.lookup_embedding_reuse(job, emb_config_key, passage_hashes)

            embeddings, emb_reused_sources, embedding_config_key = self._compute_embeddings(
                passages,
                job,
                reuse_map=emb_reuse_map,
            )

            all_reused = {}
            for pair in ocr_reused_sources:
                all_reused[pair] = True
            for item in emb_reused_sources:
                all_reused[(item["source_document_id"], item["source_artifact_generation"])] = True
            reused_sources_payload = [
                {"source_document_id": doc_id, "source_artifact_generation": gen}
                for doc_id, gen in sorted(all_reused.keys())
            ]

            result = self._publish_v2(
                job,
                file_bytes,
                passages,
                pages,
                embeddings,
                reused_sources=reused_sources_payload,
                ocr_config_key=ocr_config_key if ocr_artifacts else None,
                ocr_artifacts=ocr_artifacts,
                embedding_config_key=embedding_config_key,
            )
            if not isinstance(result, dict):
                raise RuntimeError("Invalid v2 publication response")
            status = result.get("status")
            if status == "published":
                return result["indexed_count"]
            if status in ("lease_lost", "ingestion_disabled"):
                raise PdfLeaseLost(f"Lease no longer publishable ({status})")
            if status == "reuse_invalidated":
                log_worker_event(
                    "pdf_reuse_invalidated",
                    job_id=job["job_id"],
                    document_id=job.get("document_id") or document_id,
                    attempt=job["attempt"],
                    invalidated_count=len(result.get("invalidated_source_ids") or []),
                )
                if allow_reuse:
                    continue
                raise RuntimeError("Unexpected reuse_invalidated after fresh extraction")
            raise RuntimeError(f"Unexpected v2 publish status: {status}")

        raise RuntimeError("Unreachable reuse fallback state")

    def index_document(self, document_id, job=None):
        source = json.loads(self.request("/rest/v1/rpc/get_document_index_source", payload={
            "p_document_id": document_id,
        }))
        if len(source) != 1:
            raise PdfSourceUnavailable("Uploaded document not found or unsupported")

        source = source[0]
        if job and (
            source["storage_object_id"], source["storage_version"]
        ) != (job["storage_object_id"], job["storage_version"]):
            raise PdfSourceUnavailable("Uploaded document version has changed")

        storage_path = quote(source["storage_path"], safe="/")
        file_bytes = self.request(
            "/storage/v1/object/authenticated/study-documents/" + storage_path,
            max_bytes=MAX_FILE_BYTES,
        )
        if job:
            self.renew_job(job)
        if self.page_reuse_enabled and isinstance(job, dict) and job.get("lease_token"):
            return self._index_document_with_reuse(document_id, source, file_bytes, job)
        with _JobLeaseRenewer(self, job, interval_seconds=self.lease_renew_interval) as renewer:
            extraction = self._run_extract(
                file_bytes,
                source["mime_type"],
                renewer.cancel_event if job else None,
            )
        passages = extraction["passages"] if isinstance(extraction, dict) else extraction
        if job:
            self.renew_job(job)

        embeddings = None
        if self.embedding_model is not None:
            texts = [passage["passage"] for passage in passages]
            embeddings = []
            next_renewal = 0.0
            for first in range(0, len(texts), 16):
                if job and time.monotonic() >= next_renewal:
                    self.renew_job(job)
                    next_renewal = time.monotonic() + 45
                embeddings.extend(embed_text(self.embedding_model, texts[first:first + 16], "passage: "))

        if job:
            lease_token = job.get("lease_token") if isinstance(job, dict) else None
            passages_bytes = len(json.dumps(passages, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
            embeddings_bytes = (
                len(json.dumps(embeddings, separators=(",", ":"), allow_nan=False).encode("utf-8"))
                if embeddings is not None
                else 0
            )
            if passages_bytes > MAX_STAGED_PASSAGES_BYTES or (passages_bytes + embeddings_bytes) > MAX_STAGED_BATCH_BYTES:
                batches = batch_staged_payloads(
                    passages,
                    embeddings,
                    max_batch_bytes=MAX_STAGED_BATCH_BYTES,
                    max_passages_bytes=MAX_STAGED_PASSAGES_BYTES,
                )
                stage_endpoint = "/rest/v1/rpc/stage_pdf_index_batch_lease" if lease_token else "/rest/v1/rpc/stage_pdf_index_batch"
                for batch_index, batch in enumerate(batches):
                    stage_payload = {
                        "p_job_id": job["job_id"],
                        "p_attempt": job["attempt"],
                        "p_batch_index": batch_index,
                        "p_passages": batch["passages"],
                        "p_embeddings": batch["embeddings"],
                    }
                    if lease_token:
                        stage_payload["p_lease_token"] = lease_token
                    staged = json.loads(self.request(
                        stage_endpoint,
                        payload=stage_payload,
                        max_payload=4_500_000,
                    ))
                    if staged is None:
                        raise PdfLeaseLost("Lease no longer held")
                commit_endpoint = "/rest/v1/rpc/commit_staged_pdf_evidence_lease" if lease_token else "/rest/v1/rpc/commit_staged_pdf_evidence_job"
                commit_payload = {
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                }
                if lease_token:
                    commit_payload["p_lease_token"] = lease_token
                if isinstance(extraction, dict):
                    commit_payload.update(
                        p_source_sha256=sha256(file_bytes).hexdigest(),
                        p_pages=extraction["pages"],
                    )
                published = json.loads(self.request(
                    commit_endpoint,
                    payload=commit_payload,
                    max_payload=4_500_000,
                ))
                if published is None:
                    raise PdfLeaseLost("Lease no longer held")
                return published

            endpoint = "/rest/v1/rpc/publish_pdf_index_job"
            payload = {
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
                "p_passages": passages,
                "p_embeddings": embeddings,
            }
            if isinstance(extraction, dict):
                endpoint = "/rest/v1/rpc/publish_pdf_evidence_lease" if lease_token else "/rest/v1/rpc/publish_pdf_evidence_job"
                payload.update(p_source_sha256=sha256(file_bytes).hexdigest(), p_pages=extraction["pages"])
                if lease_token:
                    payload["p_lease_token"] = lease_token
            elif lease_token:
                raise ValueError("Token-fenced lease publication requires page evidence manifest")
            published = json.loads(self.request(endpoint, payload=payload, max_payload=10_000_000))
            if published is None:
                raise PdfLeaseLost("Lease no longer held")
            return published

        payload = {
            "p_document_id": document_id,
            "p_storage_object_id": source["storage_object_id"],
            "p_storage_version": source["storage_version"],
            "p_passages": passages,
        }
        if embeddings is None:
            return json.loads(self.request("/rest/v1/rpc/replace_document_pdf_passages", payload=payload))

        payload["p_embeddings"] = embeddings
        return json.loads(self.request("/rest/v1/rpc/replace_document_pdf_passages_with_embeddings",
                                       payload=payload, max_payload=10_000_000))

    def is_ingestion_enabled(self):
        try:
            raw = self.request("/rest/v1/rpc/is_pdf_ingestion_enabled", payload={})
            return json.loads(raw) is True
        except SupabaseHttpError as exc:
            if exc.code == 404:
                # Backward-compatible fallback before Stage 2 migration is applied.
                return True
            raise

    def claim_next_job(self, worker_id=None):
        if not self.is_ingestion_enabled():
            log_worker_event(
                "worker_ingestion_paused",
                worker_id=worker_id,
                outcome="skipped",
                error_code="ingestion_disabled",
            )
            return None
        try:
            payload = {"p_worker_id": worker_id} if worker_id else {}
            jobs = json.loads(self.request("/rest/v1/rpc/claim_pdf_index_job_v3", payload=payload))
            return jobs[0] if jobs else None
        except SupabaseHttpError as exc:
            if exc.code != 404:
                raise
            # Backward-compatible fallback during rolling migration before claim_pdf_index_job_v3 exists.
            jobs = json.loads(self.request("/rest/v1/rpc/claim_pdf_index_job_v2", payload={}))
            return jobs[0] if jobs else None

    def record_heartbeat(self, worker_id, status, *, processed_delta=0, failed_delta=0, last_error_code=None):
        try:
            self.request("/rest/v1/rpc/record_pdf_worker_heartbeat", payload={
                "p_worker_id": worker_id,
                "p_status": status,
                "p_processed_delta": int(processed_delta),
                "p_failed_delta": int(failed_delta),
                "p_last_error_code": last_error_code,
                "p_semantic_enabled": self.embedding_model is not None,
                "p_pid": os.getpid(),
            })
        except (ValueError, OSError) as exc:
            err_code = classify_worker_exception(exc)
            log_worker_event(
                "worker_heartbeat_error",
                stream=sys.stderr,
                worker_id=worker_id,
                outcome=classify_worker_outcome(err_code),
                error_code=err_code,
            )

    def record_metric(
        self,
        job_id,
        document_id,
        attempt,
        outcome,
        *,
        queue_wait_ms=None,
        process_ms=None,
        passage_count=None,
        error_code=None,
        worker_id=None,
    ):
        try:
            self.request("/rest/v1/rpc/record_pdf_index_metric", payload={
                "p_job_id": job_id,
                "p_document_id": document_id,
                "p_attempt": attempt,
                "p_outcome": outcome,
                "p_queue_wait_ms": queue_wait_ms,
                "p_process_ms": process_ms,
                "p_passage_count": passage_count,
                "p_error_code": error_code,
                "p_worker_id": worker_id,
            })
        except (ValueError, OSError) as exc:
            err_code = classify_worker_exception(exc)
            log_worker_event(
                "worker_metric_error",
                stream=sys.stderr,
                job_id=job_id,
                outcome=classify_worker_outcome(err_code),
                error_code=err_code,
            )

    def get_health(self):
        return json.loads(self.request("/rest/v1/rpc/get_pdf_index_health", payload={}, max_bytes=262144))


class _BusyHeartbeatKeeper:
    """Periodically refreshes a worker's 'busy' heartbeat while a long job executes."""

    def __init__(self, indexer, worker_id, interval_seconds):
        self._indexer = indexer
        self._worker_id = worker_id
        self._interval = max(0.05, float(interval_seconds))
        self._stop = threading.Event()
        self._thread = None

    def __enter__(self):
        if not self._worker_id:
            return self
        self._indexer.record_heartbeat(self._worker_id, "busy")
        self._thread = threading.Thread(target=self._run, name="pdf-worker-heartbeat", daemon=True)
        self._thread.start()
        return self

    def _run(self):
        while not self._stop.wait(self._interval):
            self._indexer.record_heartbeat(self._worker_id, "busy")

    def __exit__(self, _exc_type, _exc, _tb):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        return False


def process_next_job(indexer, *, worker_id=None, heartbeat_interval=HEARTBEAT_INTERVAL_SECONDS):
    try:
        job = indexer.claim_next_job(worker_id=worker_id)
    except TypeError:
        job = indexer.claim_next_job()
    if not job:
        return None

    queue_wait_ms = compute_queue_wait_ms(job.get("enqueued_at"))
    started_monotonic = time.monotonic()

    finish_outcome = None
    metric_outcome = "failed"
    passage_count = None
    error_code = None

    with _BusyHeartbeatKeeper(indexer, worker_id, heartbeat_interval):
        if job["attempt"] <= 3:
            try:
                passage_count = indexer.index_document(job["document_id"], job=job)
                metric_outcome = "published"
            except PdfLeaseLost:
                metric_outcome = "lease_lost"
                error_code = "lease_lost"
            except PdfSourceUnavailable:
                metric_outcome = "source_unavailable"
                error_code = "source_unavailable"
                finish_outcome = "done"
            except PdfContentError:
                metric_outcome = "failed"
                error_code = "invalid_content"
                finish_outcome = "failed"
            except subprocess.TimeoutExpired:
                metric_outcome = "failed" if job["attempt"] >= 3 else "retry"
                error_code = "extract_timeout"
                finish_outcome = "retry"
            except (ValueError, OSError, RuntimeError):
                metric_outcome = "failed" if job["attempt"] >= 3 else "retry"
                error_code = "transient_error"
                finish_outcome = "retry"
        else:
            metric_outcome = "failed"
            error_code = "max_attempts_exceeded"
            finish_outcome = "failed"

        if finish_outcome is not None:
            lease_token = job.get("lease_token") if isinstance(job, dict) else None
            if lease_token:
                finished = json.loads(indexer.request("/rest/v1/rpc/finish_pdf_index_lease", payload={
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                    "p_lease_token": lease_token,
                    "p_outcome": finish_outcome,
                }))
            else:
                finished = json.loads(indexer.request("/rest/v1/rpc/finish_pdf_index_job", payload={
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                    "p_outcome": finish_outcome,
                }))
            if not finished:
                metric_outcome = "lease_lost"
                error_code = "lease_lost"

    process_ms = max(0, int((time.monotonic() - started_monotonic) * 1000))
    correlation_id = str(uuid4())
    retry_total = max(0, int(job["attempt"]) - 1)
    stream = sys.stdout if metric_outcome in ("published", "source_unavailable") else sys.stderr
    log_worker_event(
        "pdf_job_completed",
        stream=stream,
        worker_id=worker_id,
        correlation_id=correlation_id,
        job_id=job["job_id"],
        document_id=job["document_id"],
        attempt=job["attempt"],
        retry_total=retry_total,
        outcome=metric_outcome,
        queue_wait_ms=queue_wait_ms,
        process_ms=process_ms,
        passage_count=passage_count,
        error_code=error_code,
    )
    indexer.record_metric(
        job["job_id"],
        job["document_id"],
        job["attempt"],
        metric_outcome,
        queue_wait_ms=queue_wait_ms,
        process_ms=process_ms,
        passage_count=passage_count,
        error_code=error_code,
        worker_id=worker_id,
    )
    return {
        "correlation_id": correlation_id,
        "job_id": job["job_id"],
        "document_id": job["document_id"],
        "attempt": job["attempt"],
        "retry_total": retry_total,
        "outcome": metric_outcome,
        "queue_wait_ms": queue_wait_ms,
        "process_ms": process_ms,
        "passage_count": passage_count,
        "error_code": error_code,
    }


def _install_signal_handlers(stop_event):
    previous = {}
    if threading.current_thread() is not threading.main_thread():
        return previous

    def handle_stop(_signum, _frame):
        # Keep the signal handler reentrant-safe: no stdout/stderr writes here.
        stop_event.set()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            previous[sig] = signal.getsignal(sig)
            signal.signal(sig, handle_stop)
        except (ValueError, OSError):
            pass
    return previous


def _restore_signal_handlers(previous):
    for sig, handler in previous.items():
        try:
            signal.signal(sig, handler)
        except (ValueError, OSError):
            pass


def _sleep_with_heartbeats(
    total_seconds,
    *,
    indexer,
    worker_id,
    status,
    heartbeat_interval,
    last_heartbeat,
    stop,
    wait,
    last_error_code=None,
):
    remaining = float(total_seconds)
    chunk_limit = max(0.05, float(heartbeat_interval))
    while remaining > 0 and not stop.is_set():
        step = min(remaining, chunk_limit)
        wait(step)
        remaining -= step
        if remaining > 0 and not stop.is_set():
            indexer.record_heartbeat(worker_id, status, last_error_code=last_error_code)
            last_heartbeat = time.monotonic()
    return last_heartbeat


def run_worker(
    indexer,
    once,
    *,
    worker_id=None,
    max_jobs=None,
    poll_seconds=POLL_SECONDS,
    max_backoff_seconds=MAX_BACKOFF_SECONDS,
    heartbeat_interval=HEARTBEAT_INTERVAL_SECONDS,
    stop_event=None,
    sleep_fn=None,
):
    effective_worker_id = validate_worker_id(worker_id) if worker_id is not None else make_worker_id()
    stop = stop_event if stop_event is not None else threading.Event()
    wait = sleep_fn if sleep_fn is not None else stop.wait
    previous_signals = _install_signal_handlers(stop) if stop_event is None else {}

    consecutive_errors = 0
    jobs_handled = 0
    last_heartbeat = time.monotonic()

    try:
        indexer.record_heartbeat(effective_worker_id, "idle")
        last_heartbeat = time.monotonic()
        if once:
            result = process_next_job(indexer, worker_id=effective_worker_id, heartbeat_interval=heartbeat_interval)
            if result:
                failed = 1 if result["outcome"] == "failed" else 0
                indexer.record_heartbeat(
                    effective_worker_id,
                    "idle",
                    processed_delta=1 - failed,
                    failed_delta=failed,
                    last_error_code=result["error_code"] if failed else None,
                )
            return

        while not stop.is_set():
            if max_jobs is not None and jobs_handled >= max_jobs:
                break
            try:
                result = process_next_job(indexer, worker_id=effective_worker_id, heartbeat_interval=heartbeat_interval)
                if consecutive_errors > 0:
                    log_worker_event(
                        "pdf_worker_recovered",
                        worker_id=effective_worker_id,
                        outcome="recovered",
                        previous_consecutive_errors=consecutive_errors,
                    )
                consecutive_errors = 0
                if result:
                    jobs_handled += 1
                    failed = 1 if result["outcome"] == "failed" else 0
                    indexer.record_heartbeat(
                        effective_worker_id,
                        "idle",
                        processed_delta=1 - failed,
                        failed_delta=failed,
                        last_error_code=result["error_code"] if failed else None,
                    )
                    last_heartbeat = time.monotonic()
                    continue
                now = time.monotonic()
                if now - last_heartbeat >= heartbeat_interval:
                    indexer.record_heartbeat(effective_worker_id, "idle")
                    last_heartbeat = now
                last_heartbeat = _sleep_with_heartbeats(
                    poll_seconds,
                    indexer=indexer,
                    worker_id=effective_worker_id,
                    status="idle",
                    heartbeat_interval=heartbeat_interval,
                    last_heartbeat=last_heartbeat,
                    stop=stop,
                    wait=wait,
                )
            except (ValueError, OSError) as exc:
                consecutive_errors += 1
                delay = compute_backoff_seconds(
                    consecutive_errors, base=poll_seconds, cap=max_backoff_seconds
                )
                err_code = classify_worker_exception(exc)
                log_worker_event(
                    "pdf_worker_poll_error",
                    stream=sys.stderr,
                    worker_id=effective_worker_id,
                    outcome=classify_worker_outcome(err_code),
                    consecutive_errors=consecutive_errors,
                    backoff_seconds=delay,
                    error_code=err_code,
                )
                indexer.record_heartbeat(
                    effective_worker_id,
                    "error",
                    last_error_code="poll_error",
                )
                last_heartbeat = time.monotonic()
                last_heartbeat = _sleep_with_heartbeats(
                    delay,
                    indexer=indexer,
                    worker_id=effective_worker_id,
                    status="error",
                    heartbeat_interval=heartbeat_interval,
                    last_heartbeat=last_heartbeat,
                    stop=stop,
                    wait=wait,
                    last_error_code="poll_error",
                )
        if stop.is_set():
            log_worker_event("worker_stopping", worker_id=effective_worker_id)
    finally:
        indexer.record_heartbeat(effective_worker_id, "stopping")
        _restore_signal_handlers(previous_signals)


def main():
    parser = argparse.ArgumentParser(description="Index uploaded GetStudy PDFs and images.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("document_id", nargs="?", type=UUID)
    mode.add_argument("--worker", action="store_true", help="Consume the document indexing queue.")
    mode.add_argument("--embed-query", action="store_true", help="Read a query from stdin and write its embedding.")
    mode.add_argument("--health", action="store_true", help="Print JSON queue and worker health summary.")
    parser.add_argument("--once", action="store_true", help="In worker mode, process at most one job.")
    parser.add_argument("--max-jobs", type=int, default=None, help="In worker mode, stop after N processed jobs.")
    parser.add_argument("--poll-seconds", type=float, default=POLL_SECONDS, help="Idle poll interval in seconds.")
    parser.add_argument("--worker-id", type=str, default=None, help="Stable identifier for heartbeat reporting.")
    args = parser.parse_args()
    if (args.once or args.max_jobs is not None) and not args.worker:
        parser.error("--once and --max-jobs require --worker")
    if args.max_jobs is not None and args.max_jobs < 1:
        parser.error("--max-jobs must be >= 1")
    if not math.isfinite(args.poll_seconds) or args.poll_seconds <= 0 or args.poll_seconds > 300:
        parser.error("--poll-seconds must be a finite number between 0 and 300")
    if args.worker_id is not None:
        try:
            validate_worker_id(args.worker_id)
        except ValueError as exc:
            parser.error(f"--worker-id: {exc}")
    try:
        if args.embed_query:
            query = sys.stdin.buffer.read(1201).decode("utf-8").strip()
            if not 1 <= len(query) <= 300:
                raise ValueError("Enter a query between 1 and 300 characters")
            print(json.dumps(embed_text(load_embedding_model(), [query], "query: ")[0],
                             separators=(",", ":"), allow_nan=False))
            return 0
        if args.health:
            indexer = SupabaseIndexer(
                os.environ.get("SUPABASE_URL", ""),
                os.environ.get("SUPABASE_INDEXER_KEY", ""),
                extractor=lambda *_a: [],
            )
            print(json.dumps(indexer.get_health(), indent=2, ensure_ascii=False))
            return 0
        model = load_embedding_backend() if os.environ.get("GETSTUDY_PDF_SEMANTIC") == "1" else None
        indexer = SupabaseIndexer(os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_INDEXER_KEY", ""), model)
        if args.worker:
            run_worker(
                indexer,
                args.once,
                worker_id=args.worker_id,
                max_jobs=args.max_jobs,
                poll_seconds=args.poll_seconds,
            )
            return 0
        count = indexer.index_document(str(args.document_id))
    except (ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        print(f"Indexing failed: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    print(f"Indexed {count} passages.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
