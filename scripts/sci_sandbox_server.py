"""Trust Boundary 5: Isolated Scientific Computation Sandbox HTTP Service (PR B1).

Security invariants:
  - Holds ZERO Supabase DB/service keys, ZERO OpenRouter keys, ZERO PDF/embeddings keys.
  - Inbound authentication requires constant-time Bearer `GETSTUDY_SCI_SANDBOX_TOKEN`
    (`>= 24` printable ASCII chars) AND (when configured) strict Vercel RS256 OIDC
    via `x-vercel-trusted-oidc-idp-token` ONLY (never ambient `x-vercel-oidc-token`).
  - Minimal `/healthz` (`{"ok": true}`) — zero version/config/host oracle.
  - Bounded streaming request body (`<= 65_536 B`) independent of `Content-Length`.
  - Bounded aggregate container concurrency (`DEFAULT_MAX_CONCURRENT_CHECKS = 2`,
    immediate `429` backpressure when saturated).
  - Spawns `sci_sandbox_launcher.py` -> `scientific_sandbox.py` in a dedicated process
    group (`start_new_session=True` on POSIX) with stripped minimal env (ZERO auth token,
    ZERO OIDC vars, ZERO cloud secrets), single-thread BLAS/OpenMP, POSIX `setrlimit`,
    `stderr=DEVNULL`, bounded `stdout` read (`<= 32_768 B` before buffering), and hard
    `5s` wall-clock timeout with full process-group kill (`os.killpg`).
"""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
import signal
import subprocess
import sys
from threading import BoundedSemaphore, Thread
import time
from typing import Any

from fastapi import FastAPI, HTTPException, Request as FastAPIRequest
from fastapi.responses import JSONResponse

from vercel_oidc_auth import (
    OidcAuthError,
    VercelOidcVerifier,
    extract_caller_oidc_token,
    parse_vercel_oidc_config,
)

MAX_REQUEST_BYTES = 65_536
ALLOWED_KINDS = frozenset({
    "symbolic_residual",
    "ode_ic_check",
    "domain_roots_check",
    "unit_dimensional_check",
    "numerical_tolerance_check",
})
MAX_RESPONSE_BYTES = 32_768
DEFAULT_CHECK_TIMEOUT_SECONDS = 5.0
MAX_CHECK_TIMEOUT_SECONDS = 10.0
DEFAULT_MAX_CONCURRENT_CHECKS = 2
MAX_CONCURRENT_CHECKS_CAP = 4
MIN_TOKEN_LENGTH = 24

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_VALID_STATUSES = frozenset({"passed", "failed", "inconclusive", "timeout", "unsupported"})
_MINIMAL_CHILD_ENV_KEYS = frozenset({
    "SYSTEMROOT",
    "WINDIR",
    "PATH",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "GETSTUDY_SCI_RLIMIT_AS_MB",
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


def _build_minimal_child_env(env: dict[str, str] | None = None) -> dict[str, str]:
    source = os.environ if env is None else env
    out: dict[str, str] = {}
    for key, val in source.items():
        if key.upper() in _MINIMAL_CHILD_ENV_KEYS and isinstance(val, str):
            out[key] = val
    return out


def _kill_process_tree(proc: subprocess.Popen[bytes]) -> None:
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    try:
        proc.kill()
    except (OSError, ValueError):
        pass


def _read_bounded_stream(stream, max_bytes: int, result_box: dict[str, Any], on_exceed=None) -> None:
    buf = bytearray()
    exceeded = False
    try:
        while True:
            chunk = stream.read(4096)
            if not chunk:
                break
            if len(buf) + len(chunk) > max_bytes:
                exceeded = True
                if on_exceed is not None:
                    on_exceed()
                break
            buf.extend(chunk)
    except (OSError, ValueError):
        pass
    finally:
        result_box["bytes"] = bytes(buf)
        result_box["exceeded"] = exceeded


def _write_stdin_best_effort(stream, payload: bytes) -> None:
    if stream is None:
        return
    try:
        stream.write(payload)
        stream.flush()
    except (OSError, ValueError):
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _make_error_receipt(status: str, check_kind: str, reason: str, started: float) -> dict[str, Any]:
    return {
        "status": status,
        "checkKind": check_kind,
        "residualSummary": reason[:240],
        "toolVersions": {},
        "domainAssumptions": {},
        "durationMs": max(0, int((time.monotonic() - started) * 1000)),
        "receiptDigest": None,
    }


def run_isolated_scientific_check(
    request_bytes: bytes,
    check_kind: str,
    *,
    timeout_seconds: float = DEFAULT_CHECK_TIMEOUT_SECONDS,
    script_dir: str | None = None,
    child_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Execute a single check in a secretless, resource-limited child process group."""
    started = time.monotonic()
    base_dir = script_dir or os.path.dirname(os.path.abspath(__file__))
    launcher_path = os.path.join(base_dir, "sci_sandbox_launcher.py")
    if not os.path.isfile(launcher_path):
        return _make_error_receipt("inconclusive", check_kind, "sandbox_launcher_missing", started)

    env = _build_minimal_child_env(child_env)
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.DEVNULL,
        "env": env,
    }
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True

    try:
        proc = subprocess.Popen(
            [sys.executable, "-E", "-s", "-B", launcher_path],
            **popen_kwargs,
        )
    except OSError:
        return _make_error_receipt("inconclusive", check_kind, "sandbox_spawn_failed", started)

    stdout_box: dict[str, Any] = {"bytes": b"", "exceeded": False}
    reader = Thread(
        target=_read_bounded_stream,
        args=(proc.stdout, MAX_RESPONSE_BYTES, stdout_box, lambda: _kill_process_tree(proc)),
        daemon=True,
    )
    reader.start()

    writer = Thread(target=_write_stdin_best_effort, args=(proc.stdin, request_bytes), daemon=True)
    writer.start()

    try:
        try:
            exit_code = proc.wait(timeout=timeout_seconds)
        except subprocess.TimeoutExpired:
            _kill_process_tree(proc)
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            reader.join(timeout=1.0)
            writer.join(timeout=0.5)
            return _make_error_receipt(
                "timeout",
                check_kind,
                f"sandbox_timeout_{int(timeout_seconds * 1000)}ms",
                started,
            )
    finally:
        if proc.poll() is None:
            _kill_process_tree(proc)
        reader.join(timeout=1.5)
        writer.join(timeout=0.5)
        if not reader.is_alive() and proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass

    if stdout_box.get("exceeded"):
        return _make_error_receipt("inconclusive", check_kind, "sandbox_output_exceeded", started)
    if exit_code != 0:
        return _make_error_receipt("inconclusive", check_kind, f"sandbox_exit_{exit_code}", started)

    raw_out: bytes = stdout_box.get("bytes", b"")
    try:
        parsed = json.loads(raw_out.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return _make_error_receipt("inconclusive", check_kind, "sandbox_malformed_json", started)

    if (
        not isinstance(parsed, dict)
        or parsed.get("status") not in _VALID_STATUSES
        or not isinstance(parsed.get("checkKind"), str)
        or not isinstance(parsed.get("residualSummary"), str)
        or not isinstance(parsed.get("receiptDigest"), str)
        or not _SHA256_HEX_RE.match(parsed["receiptDigest"])
    ):
        return _make_error_receipt("inconclusive", check_kind, "sandbox_invalid_receipt_shape", started)

    return parsed


def create_app(
    *,
    bearer_token: str | None = None,
    oidc_verifier: VercelOidcVerifier | None = None,
    max_concurrent: int = DEFAULT_MAX_CONCURRENT_CHECKS,
    check_timeout_seconds: float = DEFAULT_CHECK_TIMEOUT_SECONDS,
    script_dir: str | None = None,
) -> FastAPI:
    expected_token = _validate_bearer_token(
        bearer_token if bearer_token is not None else os.environ.get("GETSTUDY_SCI_SANDBOX_TOKEN"),
        "GETSTUDY_SCI_SANDBOX_TOKEN",
    )
    bounded_concurrency = max(1, min(MAX_CONCURRENT_CHECKS_CAP, int(max_concurrent)))
    bounded_timeout = max(0.5, min(MAX_CHECK_TIMEOUT_SECONDS, float(check_timeout_seconds)))
    sem = BoundedSemaphore(value=bounded_concurrency)

    if oidc_verifier is None:
        oidc_cfg = parse_vercel_oidc_config(os.environ)
        oidc_verifier = VercelOidcVerifier(oidc_cfg) if oidc_cfg is not None else None

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    async def _authenticate(request: FastAPIRequest) -> None:
        auth_header = request.headers.get("authorization") or ""
        expected_header = f"Bearer {expected_token}"
        if not hmac.compare_digest(auth_header.encode("utf-8"), expected_header.encode("utf-8")):
            raise HTTPException(status_code=401, detail="unauthorized")
        if oidc_verifier is not None:
            try:
                oidc_token = extract_caller_oidc_token(request.headers)
                if not oidc_token:
                    raise HTTPException(status_code=401, detail="unauthorized")
                await asyncio.to_thread(oidc_verifier.verify, oidc_token)
            except OidcAuthError:
                raise HTTPException(status_code=401, detail="unauthorized") from None

    @app.get("/healthz")
    async def healthz() -> JSONResponse:
        return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})

    @app.post("/verify")
    async def verify(request: FastAPIRequest) -> JSONResponse:
        await _authenticate(request)

        content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
        if content_type != "application/json":
            raise HTTPException(status_code=415, detail="json_required")

        # Streaming body cap independent of Content-Length header.
        chunks: list[bytes] = []
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > MAX_REQUEST_BYTES:
                raise HTTPException(status_code=413, detail="request_too_large")
            chunks.append(chunk)
        raw_body = b"".join(chunks)

        try:
            parsed = json.loads(raw_body.decode("utf-8"), parse_constant=lambda _: (_ for _ in ()).throw(ValueError("non_finite")))
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
            raise HTTPException(status_code=400, detail="invalid_json") from None

        if not isinstance(parsed, dict):
            raise HTTPException(status_code=400, detail="invalid_request")
        kind = parsed.get("kind")
        if not isinstance(kind, str) or kind not in ALLOWED_KINDS:
            raise HTTPException(status_code=400, detail="unsupported_kind")

        if not sem.acquire(blocking=False):
            return JSONResponse(
                {"error": "sandbox_busy"},
                status_code=429,
                headers={"Cache-Control": "no-store", "Retry-After": "1"},
            )
        try:
            receipt = await asyncio.to_thread(
                run_isolated_scientific_check,
                raw_body,
                kind,
                timeout_seconds=bounded_timeout,
                script_dir=script_dir,
            )
            status_code = 504 if receipt.get("status") == "timeout" else 200
            return JSONResponse(receipt, status_code=status_code, headers={"Cache-Control": "no-store"})
        finally:
            sem.release()

    return app


def main() -> int:
    import uvicorn

    port = int(os.environ.get("PORT", "8080"))
    max_conc = int(os.environ.get("GETSTUDY_SCI_MAX_CONCURRENT", str(DEFAULT_MAX_CONCURRENT_CHECKS)))
    timeout_s = float(os.environ.get("GETSTUDY_SCI_TIMEOUT_SECONDS", str(DEFAULT_CHECK_TIMEOUT_SECONDS)))
    app = create_app(max_concurrent=max_conc, check_timeout_seconds=timeout_s)
    uvicorn.run(app, host="0.0.0.0", port=port, access_log=False, server_header=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
