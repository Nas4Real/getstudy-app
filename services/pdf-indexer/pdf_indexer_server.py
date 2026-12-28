"""Trust Boundary 3: Isolated PDF Indexer Supervisor Service (PR A2).

Security invariants (Hardened Option 2B + Least-Privilege Indexer):
  - ZERO PDFium, ZERO Tesseract, ZERO Pillow, ZERO PyTorch, ZERO OpenRouter keys,
    and ZERO unrestricted SUPABASE_SERVICE_ROLE_KEY.
  - Talks ONLY to the narrowly privileged Next.js Indexer Broker (`/api/ops/pdf-indexer-broker/*`)
    using a dedicated rotatable Bearer token + forwarded Vercel OIDC identity, which strictly
    allowlists lease-fenced indexing RPCs and mints 60-second single-object signed URLs ONLY
    for actively leased jobs.
  - Independently computes `verified_sha256` and `verified_byte_length` via pure-stdlib
    streaming SHA-256 on raw storage bytes (ZERO image/PDF decoding in supervisor) and
    verifies the untrusted `pdf-parser` response's `source_sha256` matches before publishing.
  - Supports graceful SIGTERM drain within Vercel's 30s termination window and bounds each
    `/wake` invocation cleanly inside Vercel Hobby's 300s Fluid Compute duration.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import os
import posixpath
import re
import signal
import socket
import threading
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlparse
from urllib.request import Request, build_opener
from uuid import UUID, uuid4
import zlib

from fastapi import FastAPI, HTTPException, Request as FastAPIRequest
from fastapi.responses import JSONResponse

from document_http import RejectRedirects
from document_types import MAX_FILE_BYTES
from embedding_constants import E5_MODEL, E5_REVISION, EMBEDDING_SPACE as E5_SPACE
from parser_sandbox import PdfContentError, read_ocr_probe, read_passages
from vercel_oidc_auth import (
    CALLER_OIDC_HEADER,
    TRUSTED_SOURCES_OIDC_HEADER,
    OidcAuthError,
    VercelOidcVerifier,
    extract_caller_oidc_token,
    parse_vercel_oidc_config,
)

MIN_TOKEN_LENGTH = 24
MAX_BROKER_RESPONSE_BYTES = 1_500_000
MAX_PARSER_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_EMBED_RESPONSE_BYTES = 2_000_000
MAX_STAGED_BATCH_BYTES = 3_000_000  # Accounts for Postgres jsonb::text ~10% expansion + Vercel 4.5 MB edge cap
MAX_STAGED_PASSAGES_BYTES = 1_700_000
DEFAULT_LEASE_RENEW_INTERVAL_SECONDS = 60.0
DEFAULT_WAKE_BUDGET_SECONDS = 220.0
DEFAULT_MAX_JOBS_PER_WAKE = 6
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_PARSER_ERROR_CODE_RE = re.compile(r"^pdf_[a-z0-9_]{2,40}$")
_OIDC_JWT_RE = re.compile(r"^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_SAFE_HOST_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,252}[a-z0-9]$")
_SIGNED_OBJECT_PREFIX = "/storage/v1/object/sign/study-documents/"


def _validate_token(token: str | None, name: str) -> str:
    if (
        not isinstance(token, str)
        or len(token) < MIN_TOKEN_LENGTH
        or token != token.strip()
        or not token.isascii()
        or not token.isprintable()
    ):
        raise ValueError(f"{name} must be >= {MIN_TOKEN_LENGTH} printable ASCII characters")
    return token


def _validate_service_origin(raw_url: str | None, name: str, *, allowed_hosts: frozenset[str] | None = None) -> tuple[str, bool]:
    trimmed = (raw_url or "").strip()
    if not trimmed:
        raise ValueError(f"{name} is required")
    parsed = urlparse(trimmed)
    host = (parsed.hostname or "").lower()
    if not host or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(f"{name} must be a clean origin without credentials or query")
    is_loopback = host in _LOOPBACK_HOSTS
    if parsed.scheme == "http":
        if not is_loopback:
            raise ValueError(f"{name} requires https for non-loopback hosts")
    elif parsed.scheme != "https":
        raise ValueError(f"{name} must use https or loopback http")
    if not is_loopback:
        if not allowed_hosts or host not in allowed_hosts:
            raise ValueError(f"{name} host is not in allowlist")
    return f"{parsed.scheme}://{parsed.netloc}", is_loopback


def _parse_allowed_hosts(raw: str | None) -> frozenset[str] | None:
    trimmed = (raw or "").strip()
    if not trimmed:
        return None
    hosts = frozenset(h.strip().lower() for h in trimmed.split(",") if h.strip())
    return hosts or None


def _sanitize_oidc_jwt(raw: str | None) -> str | None:
    if not isinstance(raw, str) or len(raw) > 8192 or raw != raw.strip():
        return None
    return raw if _OIDC_JWT_RE.match(raw) else None


def _passage_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _embedding_config_key() -> str:
    return f"{E5_MODEL}@{E5_REVISION}|{E5_SPACE}|dims=384|prefix=passage"


def _validate_unit_vector_384(raw_vec: Any) -> list[float]:
    if not isinstance(raw_vec, list) or len(raw_vec) != 384:
        raise ValueError("embedding_dim_mismatch")
    norm_sq = 0.0
    clean: list[float] = []
    for val in raw_vec:
        if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(val):
            raise ValueError("embedding_non_finite")
        fval = float(val)
        norm_sq += fval * fval
        clean.append(fval)
    if not 0.95 <= math.sqrt(norm_sq) <= 1.05:
        raise ValueError("embedding_not_unit_norm")
    return clean


def _batch_staged_payloads(passages: list[dict[str, Any]], embeddings: list[list[float]] | None) -> list[dict[str, Any]]:
    batches: list[dict[str, Any]] = []
    cur_p: list[dict[str, Any]] = []
    cur_e: list[list[float]] | None = [] if embeddings is not None else None
    cur_bytes = 64
    cur_p_bytes = 32
    for idx, passage in enumerate(passages):
        p_bytes = len(json.dumps(passage, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        e_bytes = (
            len(json.dumps(embeddings[idx], separators=(",", ":"), allow_nan=False).encode("utf-8"))
            if embeddings is not None
            else 0
        )
        item_bytes = p_bytes + e_bytes + 4
        if cur_p and (cur_bytes + item_bytes > MAX_STAGED_BATCH_BYTES or cur_p_bytes + p_bytes + 2 > MAX_STAGED_PASSAGES_BYTES):
            batches.append({"passages": cur_p, "embeddings": cur_e})
            cur_p = []
            cur_e = [] if embeddings is not None else None
            cur_bytes = 64
            cur_p_bytes = 32
        cur_p.append(passage)
        if cur_e is not None and embeddings is not None:
            cur_e.append(embeddings[idx])
        cur_bytes += item_bytes
        cur_p_bytes += p_bytes + 2
    if cur_p:
        batches.append({"passages": cur_p, "embeddings": cur_e})
    return batches


def _validate_signed_storage_url(signed_url: str, *, allowed_storage_host: str, allow_loopback: bool = False) -> str:
    if not isinstance(signed_url, str) or not signed_url or len(signed_url) > 4096 or _CONTROL_RE.search(signed_url):
        raise ValueError("invalid_signed_url")
    parsed = urlparse(signed_url)
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("signed_url_credentials_forbidden")
    if parsed.fragment:
        raise ValueError("signed_url_fragment_forbidden")
    host = (parsed.hostname or "").lower()
    expected = (allowed_storage_host or "").strip().lower()
    if not host or not expected:
        raise ValueError("signed_url_host_required")
    if parsed.scheme == "http":
        if not allow_loopback or host not in _LOOPBACK_HOSTS:
            raise ValueError("signed_url_https_required")
    elif parsed.scheme != "https":
        raise ValueError("signed_url_scheme_forbidden")
    else:
        if parsed.port not in (None, 443):
            raise ValueError("signed_url_port_forbidden")
    if host != expected:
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
    return signed_url


def _decompress_gzip_bounded(raw: bytes, max_bytes: int) -> bytes:
    """Decompress gzip strictly bounded to `max_bytes` to prevent gzip-bomb OOM DoS."""
    decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        out = decompressor.decompress(raw, max_bytes + 1)
    except zlib.error as exc:
        raise RuntimeError("invalid_gzip_payload") from exc
    if len(out) > max_bytes or decompressor.unconsumed_tail:
        raise PdfContentError("parser_response_too_large")
    tail = decompressor.flush()
    if len(out) + len(tail) > max_bytes:
        raise PdfContentError("parser_response_too_large")
    if not decompressor.eof:
        raise RuntimeError("truncated_gzip_payload")
    return out + tail


def compute_streaming_storage_sha256(
    signed_url: str,
    *,
    allowed_storage_host: str,
    allow_loopback: bool = False,
    expected_size_bytes: int | None = None,
    timeout_seconds: float = 25.0,
) -> tuple[str, int]:
    """Supervisor-side independent cryptographic SHA-256 verification without touching any parser."""
    validated_url = _validate_signed_storage_url(
        signed_url,
        allowed_storage_host=allowed_storage_host,
        allow_loopback=allow_loopback,
    )

    req = Request(validated_url, headers={"Accept": "*/*", "User-Agent": "GetStudy-PDF-Supervisor/1"}, method="GET")
    opener = build_opener(RejectRedirects())
    hasher = hashlib.sha256()
    total = 0
    try:
        with opener.open(req, timeout=timeout_seconds) as resp:
            if getattr(resp, "status", 200) != 200:
                raise RuntimeError("supervisor_hash_http_error")
            while True:
                chunk = resp.read(65_536)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_FILE_BYTES:
                    raise PdfContentError("document_exceeds_size_limit")
                hasher.update(chunk)
    except PdfContentError:
        raise
    except HTTPError as exc:
        code = int(getattr(exc, "code", 0) or 0)
        exc.close()
        if code in (400, 401, 403, 404):
            raise FileNotFoundError(f"storage_unavailable_{code}") from None
        raise RuntimeError(f"supervisor_hash_failed_{code}") from None
    except (URLError, OSError, TimeoutError):
        raise RuntimeError("supervisor_hash_transport_error") from None

    if total == 0:
        raise PdfContentError("empty_document")
    if expected_size_bytes is not None and total != expected_size_bytes:
        raise ValueError("storage_size_mismatch")
    return hasher.hexdigest(), total


class BrokeredHttpClient:
    """HTTP client talking to the narrowly privileged Next.js Indexer Broker."""

    def __init__(
        self,
        broker_origin: str,
        broker_token: str,
        *,
        is_loopback: bool = False,
        timeout_seconds: float = 30.0,
    ):
        self.origin = broker_origin.rstrip("/")
        self.token = _validate_token(broker_token, "GETSTUDY_INDEXER_BROKER_TOKEN")
        self.is_loopback = is_loopback
        self.timeout_seconds = timeout_seconds
        self._opener = build_opener(RejectRedirects())

    def _post(self, path: str, payload: dict[str, Any], *, oidc_token: str | None = None, max_bytes: int = MAX_BROKER_RESPONSE_BYTES) -> Any:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
        }
        clean_oidc = None if self.is_loopback else _sanitize_oidc_jwt(oidc_token)
        if clean_oidc:
            headers[TRUSTED_SOURCES_OIDC_HEADER] = clean_oidc
            headers[CALLER_OIDC_HEADER] = clean_oidc
        req = Request(self.origin + path, data=body, headers=headers, method="POST")
        try:
            with self._opener.open(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read(max_bytes + 1)
        except HTTPError as exc:
            code = int(getattr(exc, "code", 0) or 0)
            err_body = b""
            try:
                err_body = exc.read(512)
            except Exception:
                pass
            exc.close()
            if code == 404:
                try:
                    parsed_err = json.loads(err_body.decode("utf-8"))
                    if isinstance(parsed_err, dict) and parsed_err.get("error") == "source_unavailable":
                        raise FileNotFoundError("source_unavailable") from None
                except FileNotFoundError:
                    raise
                except Exception:
                    pass
            raise RuntimeError(f"broker_http_{code}") from None
        if len(raw) > max_bytes:
            raise ValueError("broker_response_too_large")
        return json.loads(raw.decode("utf-8"))

    def rpc(self, name: str, params: dict[str, Any], *, oidc_token: str | None = None) -> Any:
        res = self._post("/api/ops/pdf-indexer-broker/rpc", {"rpc": name, "params": params}, oidc_token=oidc_token)
        return res.get("data") if isinstance(res, dict) and "data" in res else res

    def mint_signed_url(self, job_id: int, attempt: int, lease_token: str, *, oidc_token: str | None = None) -> dict[str, Any]:
        res = self._post(
            "/api/ops/pdf-indexer-broker/signed-url",
            {"jobId": job_id, "attempt": attempt, "leaseToken": lease_token},
            oidc_token=oidc_token,
        )
        if not isinstance(res, dict) or not res.get("signedUrl"):
            raise FileNotFoundError("source_unavailable")
        return res


class RemoteParserClient:
    """Authenticated HTTP client for Trust Boundary 4 (`services/pdf-parser`)."""

    def __init__(self, parser_origin: str, parser_token: str, *, is_loopback: bool = False, timeout_seconds: float = 110.0):
        self.origin = parser_origin.rstrip("/")
        self.token = _validate_token(parser_token, "GETSTUDY_PDF_PARSER_TOKEN")
        self.is_loopback = is_loopback
        self.timeout_seconds = timeout_seconds
        self._opener = build_opener(RejectRedirects())

    def parse(
        self,
        *,
        signed_url: str,
        mime_type: str,
        mode: str = "extract",
        include_pages: bool = True,
        include_ocr_artifacts: bool = False,
        ocr_cache: dict[str, str] | None = None,
        oidc_token: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "signed_url": signed_url,
            "mime_type": mime_type,
            "mode": mode,
            "include_pages": include_pages,
            "include_ocr_artifacts": include_ocr_artifacts,
        }
        if ocr_cache:
            payload["ocr_cache"] = ocr_cache
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            "Content-Length": str(len(body)),
        }
        clean_oidc = None if self.is_loopback else _sanitize_oidc_jwt(oidc_token)
        if clean_oidc:
            headers[TRUSTED_SOURCES_OIDC_HEADER] = clean_oidc
            headers[CALLER_OIDC_HEADER] = clean_oidc
        req = Request(self.origin + "/parse", data=body, headers=headers, method="POST")
        try:
            with self._opener.open(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read(MAX_PARSER_RESPONSE_BYTES + 1)
                is_gzip = (resp.headers.get("Content-Encoding") or "").lower() == "gzip"
        except HTTPError as exc:
            code = int(getattr(exc, "code", 0) or 0)
            err_body = b""
            if code == 422:
                try:
                    err_body = exc.read(256)
                except Exception:
                    pass
            exc.close()
            if code == 404:
                raise FileNotFoundError("source_unavailable") from None
            if code == 422:
                subcode = "invalid_document_content"
                try:
                    parsed_err = json.loads(err_body.decode("utf-8"))
                    cand = parsed_err.get("error") if isinstance(parsed_err, dict) else None
                    if isinstance(cand, str) and _SAFE_PARSER_ERROR_CODE_RE.match(cand):
                        subcode = cand
                except Exception:
                    pass
                raise PdfContentError(subcode) from None
            if code == 504:
                raise TimeoutError("parser_timeout") from None
            raise RuntimeError(f"parser_http_{code}") from None
        if len(raw) > MAX_PARSER_RESPONSE_BYTES:
            raise PdfContentError("parser_response_too_large")
        if is_gzip:
            raw = _decompress_gzip_bounded(raw, MAX_PARSER_RESPONSE_BYTES)
        envelope = json.loads(raw.decode("utf-8"))
        if not isinstance(envelope, dict) or not _SHA256_RE.match(str(envelope.get("source_sha256") or "")):
            raise RuntimeError("invalid_parser_envelope")
        result_obj = envelope.get("result")
        raw_result = json.dumps(result_obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if mode == "probe_ocr":
            validated = read_ocr_probe(raw_result, mime_type)
        else:
            validated = read_passages(
                raw_result,
                mime_type,
                include_pages=include_pages,
                include_ocr_artifacts=include_ocr_artifacts,
            )
        return {
            "source_sha256": envelope["source_sha256"],
            "byte_length": int(envelope.get("byte_length") or 0),
            "result": validated,
        }


class RemoteEmbeddingsClient:
    """Authenticated HTTP client for Trust Boundary 2 (`getstudy-embeddings`)."""

    def __init__(self, emb_origin: str, emb_token: str, *, is_loopback: bool = False, timeout_seconds: float = 20.0):
        self.origin = emb_origin.rstrip("/")
        self.token = _validate_token(emb_token, "GETSTUDY_EMBEDDINGS_TOKEN")
        self.is_loopback = is_loopback
        self.timeout_seconds = timeout_seconds
        self._opener = build_opener(RejectRedirects())

    def embed_passages(self, texts: list[str], *, oidc_token: str | None = None) -> list[list[float]]:
        if not texts:
            return []
        out: list[list[float]] = []
        for start in range(0, len(texts), 16):
            batch = texts[start : start + 16]
            body = json.dumps({"passages": batch}, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
            headers = {
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-Request-Deadline-Ms": str(int(self.timeout_seconds * 1000)),
            }
            clean_oidc = None if self.is_loopback else _sanitize_oidc_jwt(oidc_token)
            if clean_oidc:
                headers[TRUSTED_SOURCES_OIDC_HEADER] = clean_oidc
                headers[CALLER_OIDC_HEADER] = clean_oidc
            req = Request(self.origin + "/embed-passages", data=body, headers=headers, method="POST")
            with self._opener.open(req, timeout=self.timeout_seconds) as resp:
                if getattr(resp, "status", 200) != 200:
                    raise RuntimeError(f"embeddings_http_{resp.status}")
                raw = resp.read(MAX_EMBED_RESPONSE_BYTES + 1)
            if len(raw) > MAX_EMBED_RESPONSE_BYTES:
                raise RuntimeError("embeddings_response_too_large")
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict) or payload.get("model") != E5_MODEL or payload.get("revision") != E5_REVISION:
                raise RuntimeError("embeddings_model_mismatch")
            vectors = payload.get("embeddings")
            if not isinstance(vectors, list) or len(vectors) != len(batch):
                raise RuntimeError("embeddings_batch_mismatch")
            for vec in vectors:
                out.append(_validate_unit_vector_384(vec))
        return out


class _SupervisorLeaseRenewer:
    """Periodically renews an active token-fenced lease during long OCR/embedding jobs."""

    def __init__(
        self,
        broker: Any,
        job: dict[str, Any],
        *,
        oidc_token: str | None = None,
        interval_seconds: float = DEFAULT_LEASE_RENEW_INTERVAL_SECONDS,
    ):
        self._broker = broker
        self._job = job
        self._oidc_token = oidc_token
        self._interval = max(1.0, float(interval_seconds))
        self._stop = threading.Event()
        self.lease_lost = False
        self._thread: threading.Thread | None = None

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            try:
                ok = self._broker.rpc(
                    "renew_pdf_index_lease",
                    {
                        "p_job_id": self._job["job_id"],
                        "p_attempt": self._job["attempt"],
                        "p_lease_token": self._job["lease_token"],
                    },
                    oidc_token=self._oidc_token,
                )
                if ok is False:
                    self.lease_lost = True
                    return
            except Exception:
                pass

    def __enter__(self) -> "_SupervisorLeaseRenewer":
        self._thread = threading.Thread(target=self._run, name="supervisor-lease-renewer", daemon=True)
        self._thread.start()
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> bool:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        return False


class PdfIndexerSupervisor:
    """Orchestrates lease-fenced indexing across broker, parser, and embeddings services."""

    def __init__(
        self,
        *,
        broker: BrokeredHttpClient,
        parser: RemoteParserClient,
        embeddings: RemoteEmbeddingsClient | None,
        allowed_storage_host: str,
        allow_loopback_storage: bool = False,
        page_reuse_enabled: bool = False,
        hash_verifier=None,
        worker_id: str | None = None,
        lease_renew_interval: float = DEFAULT_LEASE_RENEW_INTERVAL_SECONDS,
    ):
        clean_storage_host = (allowed_storage_host or "").strip().lower()
        if not clean_storage_host or (
            not _SAFE_HOST_RE.match(clean_storage_host)
            and not (allow_loopback_storage and clean_storage_host in _LOOPBACK_HOSTS)
        ):
            raise ValueError("GETSTUDY_ALLOWED_SUPABASE_STORAGE_HOST must be a valid hostname")
        self.broker = broker
        self.parser = parser
        self.embeddings = embeddings
        self.allowed_storage_host = clean_storage_host
        self.allow_loopback_storage = allow_loopback_storage
        self.page_reuse_enabled = page_reuse_enabled
        self.hash_verifier = hash_verifier or compute_streaming_storage_sha256
        self.lease_renew_interval = lease_renew_interval
        host = (socket.gethostname() or "supervisor")[:48]
        self.worker_id = worker_id or f"sup-{host}-{os.getpid()}-{uuid4().hex[:8]}"
        self.stop_event = threading.Event()

    def _finish_lease(self, job: dict[str, Any], outcome: str, *, oidc_token: str | None) -> bool:
        return bool(
            self.broker.rpc(
                "finish_pdf_index_lease",
                {
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                    "p_lease_token": job["lease_token"],
                    "p_outcome": outcome,
                },
                oidc_token=oidc_token,
            )
        )

    def _publish_v2(
        self,
        job: dict[str, Any],
        source_sha256: str,
        passages: list[dict[str, Any]],
        pages: list[dict[str, Any]],
        embeddings: list[list[float]] | None,
        *,
        reused_sources: list[dict[str, str]],
        ocr_config_key: str | None,
        ocr_artifacts: list[dict[str, Any]],
        embedding_config_key: str | None,
        oidc_token: str | None,
    ) -> dict[str, Any]:
        passages_bytes = len(json.dumps(passages, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        emb_bytes = (
            len(json.dumps(embeddings, separators=(",", ":"), allow_nan=False).encode("utf-8"))
            if embeddings is not None
            else 0
        )
        pages_bytes = len(json.dumps(pages, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        ocr_bytes = len(json.dumps(ocr_artifacts, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        if (
            passages_bytes > MAX_STAGED_PASSAGES_BYTES
            or (passages_bytes + emb_bytes + pages_bytes + ocr_bytes) > MAX_STAGED_BATCH_BYTES
        ):
            batches = _batch_staged_payloads(passages, embeddings)
            for idx, batch in enumerate(batches):
                staged = self.broker.rpc(
                    "stage_pdf_index_batch_lease",
                    {
                        "p_job_id": job["job_id"],
                        "p_attempt": job["attempt"],
                        "p_lease_token": job["lease_token"],
                        "p_batch_index": idx,
                        "p_passages": batch["passages"],
                        "p_embeddings": batch["embeddings"],
                    },
                    oidc_token=oidc_token,
                )
                if staged is None:
                    return {"status": "lease_lost"}
            return self.broker.rpc(
                "commit_staged_pdf_evidence_lease_v2",
                {
                    "p_job_id": job["job_id"],
                    "p_attempt": job["attempt"],
                    "p_lease_token": job["lease_token"],
                    "p_source_sha256": source_sha256,
                    "p_pages": pages,
                    "p_reused_sources": reused_sources,
                    "p_ocr_config_key": ocr_config_key,
                    "p_ocr_artifacts": ocr_artifacts,
                    "p_embedding_config_key": embedding_config_key,
                },
                oidc_token=oidc_token,
            )

        return self.broker.rpc(
            "publish_pdf_evidence_lease_v2",
            {
                "p_job_id": job["job_id"],
                "p_attempt": job["attempt"],
                "p_lease_token": job["lease_token"],
                "p_passages": passages,
                "p_embeddings": embeddings,
                "p_source_sha256": source_sha256,
                "p_pages": pages,
                "p_reused_sources": reused_sources,
                "p_ocr_config_key": ocr_config_key,
                "p_ocr_artifacts": ocr_artifacts,
                "p_embedding_config_key": embedding_config_key,
            },
            oidc_token=oidc_token,
        )

    def process_one_job(self, *, oidc_token: str | None = None) -> dict[str, Any] | None:
        if self.stop_event.is_set():
            return None
        claimed = self.broker.rpc(
            "claim_pdf_index_job_v4",
            {
                "p_worker_id": self.worker_id,
                "p_lease_seconds": 180,
                "p_max_lease_seconds": 900,
                "p_max_owner_concurrent": 1,
                "p_max_global_concurrent": 4,
            },
            oidc_token=oidc_token,
        )
        if not claimed:
            return None
        job = claimed[0] if isinstance(claimed, list) else claimed
        started = time.monotonic()
        outcome = "failed"
        error_code: str | None = None
        passage_count: int | None = None

        try:
            if int(job["attempt"]) > 3:
                self._finish_lease(job, "failed", oidc_token=oidc_token)
                outcome = "failed"
                error_code = "max_attempts_exceeded"
            else:
                src = self.broker.mint_signed_url(
                    job["job_id"], job["attempt"], job["lease_token"], oidc_token=oidc_token
                )
                signed_url = src["signedUrl"]
                mime_type = src["mimeType"]
                expected_size = src.get("sizeBytes")

                # Supervisor independently establishes document identity & integrity (Refinement #3).
                with _SupervisorLeaseRenewer(
                    self.broker,
                    job,
                    oidc_token=oidc_token,
                    interval_seconds=self.lease_renew_interval,
                ) as renewer:
                    verified_sha256, verified_size = self.hash_verifier(
                        signed_url,
                        allowed_storage_host=self.allowed_storage_host,
                        allow_loopback=self.allow_loopback_storage,
                        expected_size_bytes=expected_size if isinstance(expected_size, int) else None,
                    )

                    parsed_env = self.parser.parse(
                        signed_url=signed_url,
                        mime_type=mime_type,
                        mode="extract",
                        include_pages=True,
                        include_ocr_artifacts=self.page_reuse_enabled,
                        oidc_token=oidc_token,
                    )
                    if parsed_env["source_sha256"] != verified_sha256 or parsed_env["byte_length"] != verified_size:
                        raise RuntimeError("parser_integrity_mismatch")

                    extraction = parsed_env["result"]
                    passages = extraction["passages"]
                    pages = extraction["pages"]
                    ocr_config_key = extraction.get("ocr_config_key") if self.page_reuse_enabled else None
                    ocr_artifacts = (extraction.get("ocr_artifacts") or []) if self.page_reuse_enabled else []

                    embeddings: list[list[float]] | None = None
                    emb_config_key: str | None = None
                    if self.embeddings is not None:
                        embeddings = self.embeddings.embed_passages(
                            [p["passage"] for p in passages], oidc_token=oidc_token
                        )
                        emb_config_key = _embedding_config_key()

                    if renewer.lease_lost:
                        pub: Any = {"status": "lease_lost"}
                    else:
                        pub = self._publish_v2(
                            job,
                            verified_sha256,
                            passages,
                            pages,
                            embeddings,
                            reused_sources=[],
                            ocr_config_key=ocr_config_key if ocr_artifacts else None,
                            ocr_artifacts=ocr_artifacts,
                            embedding_config_key=emb_config_key,
                            oidc_token=oidc_token,
                        )
                pub_status = pub.get("status") if isinstance(pub, dict) else None
                if pub_status == "published":
                    outcome = "published"
                    passage_count = int(pub.get("indexed_count", len(passages)))
                elif pub_status in ("lease_lost", "ingestion_disabled"):
                    outcome = "lease_lost"
                    error_code = str(pub_status)
                else:
                    raise RuntimeError(f"publish_unexpected_{pub_status}")
        except FileNotFoundError:
            self._finish_lease(job, "done", oidc_token=oidc_token)
            outcome = "source_unavailable"
            error_code = "source_unavailable"
        except PdfContentError as exc:
            self._finish_lease(job, "failed", oidc_token=oidc_token)
            outcome = "failed"
            cand_code = str(exc).strip()
            error_code = cand_code if _SAFE_PARSER_ERROR_CODE_RE.match(cand_code) else "invalid_content"
        except TimeoutError:
            self._finish_lease(job, "retry", oidc_token=oidc_token)
            outcome = "failed" if int(job["attempt"]) >= 3 else "retry"
            error_code = "extract_timeout"
        except Exception:
            try:
                self._finish_lease(job, "retry", oidc_token=oidc_token)
            except Exception:
                pass
            outcome = "failed" if int(job["attempt"]) >= 3 else "retry"
            error_code = "transient_error"

        process_ms = max(0, int((time.monotonic() - started) * 1000))
        try:
            self.broker.rpc(
                "record_pdf_index_metric",
                {
                    "p_job_id": job["job_id"],
                    "p_document_id": job["document_id"],
                    "p_attempt": job["attempt"],
                    "p_outcome": outcome,
                    "p_process_ms": process_ms,
                    "p_passage_count": passage_count,
                    "p_error_code": error_code,
                    "p_worker_id": self.worker_id,
                },
                oidc_token=oidc_token,
            )
        except Exception:
            pass

        return {
            "job_id": job["job_id"],
            "document_id": job["document_id"],
            "attempt": job["attempt"],
            "outcome": outcome,
            "passage_count": passage_count,
            "process_ms": process_ms,
            "error_code": error_code,
        }

    def drain_batch(
        self,
        *,
        max_jobs: int = DEFAULT_MAX_JOBS_PER_WAKE,
        wall_budget_seconds: float = DEFAULT_WAKE_BUDGET_SECONDS,
        oidc_token: str | None = None,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + max(5.0, min(float(wall_budget_seconds), 250.0))
        results: list[dict[str, Any]] = []
        limit = max(1, min(int(max_jobs), 20))
        try:
            self.broker.rpc(
                "record_pdf_worker_heartbeat",
                {
                    "p_worker_id": self.worker_id,
                    "p_status": "busy",
                    "p_processed_delta": 0,
                    "p_failed_delta": 0,
                    "p_last_error_code": None,
                    "p_semantic_enabled": self.embeddings is not None,
                    "p_pid": os.getpid(),
                },
                oidc_token=oidc_token,
            )
        except Exception:
            pass

        while len(results) < limit and time.monotonic() < deadline and not self.stop_event.is_set():
            res = self.process_one_job(oidc_token=oidc_token)
            if res is None:
                break
            results.append(res)

        published = sum(1 for r in results if r["outcome"] == "published")
        failed = sum(1 for r in results if r["outcome"] == "failed")
        try:
            self.broker.rpc(
                "record_pdf_worker_heartbeat",
                {
                    "p_worker_id": self.worker_id,
                    "p_status": "stopping" if self.stop_event.is_set() else "idle",
                    "p_processed_delta": published,
                    "p_failed_delta": failed,
                    "p_last_error_code": next((r["error_code"] for r in reversed(results) if r["error_code"]), None),
                    "p_semantic_enabled": self.embeddings is not None,
                    "p_pid": os.getpid(),
                },
                oidc_token=oidc_token,
            )
        except Exception:
            pass

        return {
            "ok": True,
            "processed": len(results),
            "published": published,
            "failed": failed,
            "stopped_early": self.stop_event.is_set(),
            "jobs": results,
        }


def create_indexer_app(
    *,
    inbound_token: str,
    supervisor: PdfIndexerSupervisor,
    oidc_verifier: VercelOidcVerifier | None = None,
) -> FastAPI:
    expected_token = _validate_token(inbound_token, "GETSTUDY_PDF_INDEXER_TOKEN")
    app = FastAPI(title="GetStudy PDF Indexer Supervisor", docs_url=None, redoc_url=None, openapi_url=None)
    wake_lock = asyncio.Lock()

    async def _require_auth(request: FastAPIRequest) -> str | None:
        auth_header = request.headers.get("authorization") or ""
        expected_header = f"Bearer {expected_token}"
        if not hmac.compare_digest(auth_header.encode("utf-8"), expected_header.encode("utf-8")):
            raise HTTPException(status_code=401, detail="unauthorized")
        if oidc_verifier is not None:
            try:
                idp_token = extract_caller_oidc_token(request.headers)
                await asyncio.to_thread(oidc_verifier.verify, idp_token)
            except OidcAuthError:
                raise HTTPException(status_code=401, detail="unauthorized") from None
        # Outbound OIDC token issued by Vercel for THIS supervisor container when calling broker/parser/embeddings.
        return _sanitize_oidc_jwt(request.headers.get("x-vercel-oidc-token"))

    @app.get("/healthz")
    async def healthz() -> JSONResponse:
        if oidc_verifier is not None:
            return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
        return JSONResponse({"ok": True, "service": "pdf-indexer"}, headers={"Cache-Control": "no-store"})

    @app.post("/wake")
    async def wake(request: FastAPIRequest) -> JSONResponse:
        outbound_oidc = await _require_auth(request)
        max_jobs = DEFAULT_MAX_JOBS_PER_WAKE
        wall_budget = DEFAULT_WAKE_BUDGET_SECONDS
        try:
            raw = await request.body()
            if raw:
                if len(raw) > 8192:
                    return JSONResponse({"error": "payload_too_large"}, status_code=413)
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("max_jobs"), int):
                        max_jobs = max(1, min(parsed["max_jobs"], 10))
                    if isinstance(parsed.get("wall_budget_seconds"), (int, float)) and not isinstance(
                        parsed.get("wall_budget_seconds"), bool
                    ):
                        wall_budget = max(5.0, min(float(parsed["wall_budget_seconds"]), 240.0))
        except Exception:
            return JSONResponse({"error": "invalid_json"}, status_code=400)

        if wake_lock.locked():
            return JSONResponse(
                {"ok": True, "outcome": "already_running", "processed": 0},
                status_code=200,
                headers={"Cache-Control": "no-store"},
            )
        async with wake_lock:
            summary = await asyncio.to_thread(
                supervisor.drain_batch,
                max_jobs=max_jobs,
                wall_budget_seconds=wall_budget,
                oidc_token=outbound_oidc,
            )
        return JSONResponse(summary, status_code=200, headers={"Cache-Control": "no-store"})

    return app


def build_indexer_app_from_env(env: dict[str, str] | Any = None) -> FastAPI:
    source = os.environ if env is None else env
    broker_origin, broker_loopback = _validate_service_origin(
        source.get("GETSTUDY_INDEXER_BROKER_URL"),
        "GETSTUDY_INDEXER_BROKER_URL",
        allowed_hosts=_parse_allowed_hosts(source.get("GETSTUDY_INDEXER_BROKER_ALLOWED_HOSTS")),
    )
    parser_origin, parser_loopback = _validate_service_origin(
        source.get("GETSTUDY_PDF_PARSER_URL"),
        "GETSTUDY_PDF_PARSER_URL",
        allowed_hosts=_parse_allowed_hosts(source.get("GETSTUDY_PDF_PARSER_ALLOWED_HOSTS")),
    )
    emb_client: RemoteEmbeddingsClient | None = None
    if (source.get("GETSTUDY_EMBEDDINGS_SERVICE_URL") or "").strip():
        emb_origin, emb_loopback = _validate_service_origin(
            source.get("GETSTUDY_EMBEDDINGS_SERVICE_URL"),
            "GETSTUDY_EMBEDDINGS_SERVICE_URL",
            allowed_hosts=_parse_allowed_hosts(source.get("GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS")),
        )
        emb_client = RemoteEmbeddingsClient(
            emb_origin,
            source.get("GETSTUDY_EMBEDDINGS_TOKEN") or "",
            is_loopback=emb_loopback,
        )

    broker = BrokeredHttpClient(
        broker_origin,
        source.get("GETSTUDY_INDEXER_BROKER_TOKEN") or "",
        is_loopback=broker_loopback,
    )
    parser = RemoteParserClient(
        parser_origin,
        source.get("GETSTUDY_PDF_PARSER_TOKEN") or "",
        is_loopback=parser_loopback,
    )
    supervisor = PdfIndexerSupervisor(
        broker=broker,
        parser=parser,
        embeddings=emb_client,
        allowed_storage_host=(source.get("GETSTUDY_ALLOWED_SUPABASE_STORAGE_HOST") or "").strip(),
        allow_loopback_storage=(source.get("GETSTUDY_ALLOW_LOOPBACK_STORAGE") or "").strip() == "1",
        page_reuse_enabled=(source.get("GETSTUDY_PDF_PAGE_REUSE") or "").strip() == "1",
    )

    def _handle_sigterm(_signum: int, _frame: Any) -> None:
        supervisor.stop_event.set()

    if threading.current_thread() is threading.main_thread():
        for sig_name in ("SIGTERM", "SIGINT"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, _handle_sigterm)
                except (ValueError, OSError):
                    pass

    oidc_cfg = parse_vercel_oidc_config(source)
    oidc_verifier = VercelOidcVerifier(oidc_cfg) if oidc_cfg is not None else None
    return create_indexer_app(
        inbound_token=source.get("GETSTUDY_PDF_INDEXER_TOKEN") or "",
        supervisor=supervisor,
        oidc_verifier=oidc_verifier,
    )


def main() -> int:
    import uvicorn

    port = int((os.environ.get("PORT") or "80").strip())
    host = (os.environ.get("HOST") or "0.0.0.0").strip()
    app = build_indexer_app_from_env(os.environ)
    uvicorn.run(app, host=host, port=port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
