"""Offline unit & ASGI security tests for Hardened Option 2B pdf-parser and pdf-indexer services (PR A2)."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from pdf_parser_server import (
    MAX_RESPONSE_BYTES,
    create_parser_app,
    validate_parser_signed_url,
)
from pdf_indexer_server import (
    BrokeredHttpClient,
    PdfIndexerSupervisor,
    _decompress_gzip_bounded,
    _validate_service_origin,
    _validate_signed_storage_url,
    create_indexer_app,
)
from parser_sandbox import PdfContentError
from test_vercel_oidc_auth import _TEST_JWKS, _sign_rs256_jwt
from vercel_oidc_auth import VercelOidcConfig, VercelOidcVerifier

REPO_ROOT = Path(__file__).resolve().parent.parent
TEST_TOKEN = "a" * 32
TEST_INDEXER_TOKEN = "b" * 32
TEST_HOST = "projref1234567890abcd.supabase.co"
VALID_SIGNED_URL = (
    f"https://{TEST_HOST}/storage/v1/object/sign/study-documents/owner/doc.pdf?token=secret-tok-123"
)


def _asgi_call(app, method: str, path: str, headers: dict[str, str] | None = None, body: bytes = b"") -> tuple[int, dict[str, str], bytes]:
    async def _run():
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": b"",
            "headers": [(k.lower().encode("latin1"), v.encode("latin1")) for k, v in (headers or {}).items()],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 80),
        }
        sent = False
        status_code = 500
        resp_headers: dict[str, str] = {}
        chunks: list[bytes] = []

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                for k, v in message.get("headers", []):
                    resp_headers[k.decode("latin1").lower()] = v.decode("latin1")
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))

        await app(scope, receive, send)
        return status_code, resp_headers, b"".join(chunks)

    return asyncio.run(_run())


class TestPdfParserSecurity(unittest.TestCase):
    def test_validate_signed_url_strict_allowlist(self):
        self.assertEqual(
            validate_parser_signed_url(VALID_SIGNED_URL, allowed_host=TEST_HOST),
            VALID_SIGNED_URL,
        )
        bad_urls = [
            f"http://{TEST_HOST}/storage/v1/object/sign/study-documents/a.pdf?token=1",  # non-https
            "https://evil.example.com/storage/v1/object/sign/study-documents/a.pdf?token=1",  # foreign host
            f"https://user:pass@{TEST_HOST}/storage/v1/object/sign/study-documents/a.pdf?token=1",  # creds
            f"https://{TEST_HOST}/storage/v1/object/authenticated/study-documents/a.pdf?token=1",  # not signed path
            f"https://{TEST_HOST}/storage/v1/object/sign/study-documents/../other/a.pdf?token=1",  # traversal
            f"https://{TEST_HOST}/storage/v1/object/sign/study-documents/a.pdf",  # missing token
            f"https://{TEST_HOST}/storage/v1/object/sign/study-documents/a.pdf?token=1#frag",  # fragment
            f"https://{TEST_HOST}/storage/v1/object/sign/study-documents/a.pdf?token=1\r\nX-Inject: 1",  # CRLF
            f"https://{TEST_HOST}:8443/storage/v1/object/sign/study-documents/a.pdf?token=1",  # non-443 port
        ]
        for url in bad_urls:
            with self.assertRaises(ValueError, msg=f"expected rejection for {url}"):
                validate_parser_signed_url(url, allowed_host=TEST_HOST)
            with self.assertRaises(ValueError, msg=f"expected supervisor rejection for {url}"):
                _validate_signed_storage_url(url, allowed_storage_host=TEST_HOST)

    def test_parser_dual_factor_oidc_and_redaction(self):
        now = 1_800_000_000.0
        cfg = VercelOidcConfig(
            issuer="https://oidc.vercel.com/nas-9c1f",
            audience="https://vercel.com/nas-9c1f",
            owner_id="team_test",
            allowed_project_ids=frozenset({"prj_indexer"}),
            allowed_environments=frozenset({"production"}),
        )
        verifier = VercelOidcVerifier(cfg, jwks_fetcher=lambda _u: _TEST_JWKS, clock=lambda: now)
        valid_jwt = _sign_rs256_jwt(
            {
                "iss": cfg.issuer,
                "aud": cfg.audience,
                "owner_id": "team_test",
                "project_id": "prj_indexer",
                "environment": "production",
                "iat": int(now) - 10,
                "exp": int(now) + 300,
            }
        )

        def fake_downloader(_url, **_kwargs):
            raw = b"%PDF-1.4 sample"
            return raw, hashlib.sha256(raw).hexdigest()

        def fake_decoder(_bytes, _mime, **_kwargs):
            return {
                "pages": [{"page": 1, "width": 595, "height": 842, "rotation": 0, "regions": []}],
                "passages": [{"page_number": 1, "passage_number": 1, "passage": "Cours maths.", "extraction_method": "embedded_text"}],
            }

        app = create_parser_app(
            token=TEST_TOKEN,
            allowed_storage_host=TEST_HOST,
            oidc_verifier=verifier,
            downloader=fake_downloader,
            decoder=fake_decoder,
        )

        # Minimal healthz when OIDC enabled
        code, _, raw = _asgi_call(app, "GET", "/healthz")
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw), {"ok": True})

        req_body = json.dumps({"signed_url": VALID_SIGNED_URL, "mime_type": "application/pdf"}).encode()
        # Reject ambient x-vercel-oidc-token fallback!
        code, _, _ = _asgi_call(
            app,
            "POST",
            "/parse",
            headers={
                "Authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-oidc-token": valid_jwt,
                "Content-Type": "application/json",
            },
            body=req_body,
        )
        self.assertEqual(code, 401)

        # Accept valid Bearer + x-vercel-trusted-oidc-idp-token with gzip response
        code, hdrs, raw = _asgi_call(
            app,
            "POST",
            "/parse",
            headers={
                "Authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-trusted-oidc-idp-token": valid_jwt,
                "Accept-Encoding": "gzip",
                "Content-Type": "application/json",
            },
            body=req_body,
        )
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("content-encoding"), "gzip")
        decoded = json.loads(gzip.decompress(raw))
        self.assertEqual(decoded["byte_length"], len(b"%PDF-1.4 sample"))
        self.assertEqual(decoded["source_sha256"], hashlib.sha256(b"%PDF-1.4 sample").hexdigest())

        # Accept valid Bearer + x-getstudy-caller-oidc-token alone (Vercel Edge strips x-vercel-trusted-oidc-idp-token)
        code, _, _ = _asgi_call(
            app,
            "POST",
            "/parse",
            headers={
                "Authorization": f"Bearer {TEST_TOKEN}",
                "x-getstudy-caller-oidc-token": valid_jwt,
                "Content-Type": "application/json",
            },
            body=req_body,
        )
        self.assertEqual(code, 200)

        # Reject mismatched dual OIDC headers fail-closed
        code, _, _ = _asgi_call(
            app,
            "POST",
            "/parse",
            headers={
                "Authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-trusted-oidc-idp-token": "aaaaaaaa.bbbbbbbb.cccccccc",
                "x-getstudy-caller-oidc-token": valid_jwt,
                "Content-Type": "application/json",
            },
            body=req_body,
        )
        self.assertEqual(code, 401)

        # Verify signed URL is NEVER echoed on error paths
        def failing_downloader(_url, **_kwargs):
            raise FileNotFoundError("storage_object_unavailable_404")

        err_app = create_parser_app(
            token=TEST_TOKEN,
            allowed_storage_host=TEST_HOST,
            downloader=failing_downloader,
            decoder=fake_decoder,
        )
        code, _, raw = _asgi_call(
            err_app,
            "POST",
            "/parse",
            headers={"Authorization": f"Bearer {TEST_TOKEN}", "Content-Type": "application/json"},
            body=req_body,
        )
        self.assertEqual(code, 404)
        self.assertNotIn(b"secret-tok-123", raw)
        self.assertNotIn(TEST_HOST.encode(), raw)

    def test_parser_rejects_oversized_response(self):
        big_text = "x" * (MAX_RESPONSE_BYTES + 10_000)

        app = create_parser_app(
            token=TEST_TOKEN,
            allowed_storage_host=TEST_HOST,
            downloader=lambda _u, **_k: (b"%PDF-1.4", hashlib.sha256(b"%PDF-1.4").hexdigest()),
            decoder=lambda _b, _m, **_k: {"pages": [], "passages": [{"passage": big_text}]},
        )
        code, _, raw = _asgi_call(
            app,
            "POST",
            "/parse",
            headers={"Authorization": f"Bearer {TEST_TOKEN}", "Content-Type": "application/json"},
            body=json.dumps({"signed_url": VALID_SIGNED_URL, "mime_type": "application/pdf"}).encode(),
        )
        self.assertEqual(code, 413)
        self.assertEqual(json.loads(raw)["error"], "response_too_large")

    def test_decode_launcher_refuses_secret_env_leak(self):
        launcher = REPO_ROOT / "scripts" / "pdf_decode_launcher.py"
        env = {
            **os.environ,
            "SUPABASE_SERVICE_ROLE_KEY": "should-never-reach-decoder",
        }
        proc = subprocess.run(
            [sys.executable, "-B", str(launcher), "application/pdf"],
            input=b"",
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 126)
        self.assertIn(b"decoder_secret_env_forbidden", proc.stderr)


class TestPdfIndexerSupervisor(unittest.TestCase):
    def test_supervisor_rejects_parser_sha_mismatch_and_publishes_verified_job(self):
        expected_sha = hashlib.sha256(b"real-pdf-bytes").hexdigest()
        tampered_sha = hashlib.sha256(b"tampered-bytes").hexdigest()
        rpc_calls: list[tuple[str, dict]] = []

        class FakeBroker:
            def __init__(self):
                self.served = False

            def rpc(self, name, params, *, oidc_token=None):
                rpc_calls.append((name, params))
                if name == "claim_pdf_index_job_v4":
                    if self.served:
                        return []
                    self.served = True
                    return [{
                        "job_id": 42,
                        "attempt": 1,
                        "document_id": "11111111-1111-4111-8111-111111111111",
                        "lease_token": "22222222-2222-4222-8222-222222222222",
                    }]
                if name == "publish_pdf_evidence_lease_v2":
                    return {"status": "published", "indexed_count": 1}
                return True

            def mint_signed_url(self, job_id, attempt, lease_token, *, oidc_token=None):
                return {"signedUrl": VALID_SIGNED_URL, "mimeType": "application/pdf", "sizeBytes": 14}

        class TamperedParser:
            def parse(self, **_kwargs):
                return {
                    "source_sha256": tampered_sha,
                    "byte_length": 14,
                    "result": {
                        "pages": [{"page": 1, "width": 595, "height": 842, "rotation": 0, "regions": []}],
                        "passages": [{"page_number": 1, "passage_number": 1, "passage": "Tampered", "extraction_method": "embedded_text"}],
                    },
                }

        sup_tampered = PdfIndexerSupervisor(
            broker=FakeBroker(),
            parser=TamperedParser(),
            embeddings=None,
            allowed_storage_host=TEST_HOST,
            hash_verifier=lambda _u, **_k: (expected_sha, 14),
            worker_id="test-sup",
        )
        res = sup_tampered.process_one_job()
        self.assertEqual(res["outcome"], "retry")
        self.assertFalse(any(name == "publish_pdf_evidence_lease_v2" for name, _ in rpc_calls))
        self.assertTrue(any(name == "finish_pdf_index_lease" and p["p_outcome"] == "retry" for name, p in rpc_calls))

        # Happy path with matching supervisor SHA-256 + embeddings + ASGI /wake endpoint
        rpc_calls.clear()

        class GoodParser:
            def parse(self, **_kwargs):
                return {
                    "source_sha256": expected_sha,
                    "byte_length": 14,
                    "result": {
                        "pages": [{"page": 1, "width": 595, "height": 842, "rotation": 0, "regions": []}],
                        "passages": [{"page_number": 1, "passage_number": 1, "passage": "Théorème des valeurs intermédiaires.", "extraction_method": "embedded_text"}],
                    },
                }

        class GoodEmbeddings:
            def embed_passages(self, texts, *, oidc_token=None):
                return [[1.0] + [0.0] * 383 for _ in texts]

        sup_good = PdfIndexerSupervisor(
            broker=FakeBroker(),
            parser=GoodParser(),
            embeddings=GoodEmbeddings(),
            allowed_storage_host=TEST_HOST,
            hash_verifier=lambda _u, **_k: (expected_sha, 14),
            worker_id="test-sup-ok",
        )
        app = create_indexer_app(inbound_token=TEST_INDEXER_TOKEN, supervisor=sup_good)
        code, _, raw = _asgi_call(
            app,
            "POST",
            "/wake",
            headers={"Authorization": f"Bearer {TEST_INDEXER_TOKEN}", "Content-Type": "application/json"},
            body=b'{"max_jobs": 2}',
        )
        self.assertEqual(code, 200)
        summary = json.loads(raw)
        self.assertEqual(summary["published"], 1)
        self.assertEqual(summary["processed"], 1)
        pub_calls = [p for name, p in rpc_calls if name == "publish_pdf_evidence_lease_v2"]
        self.assertEqual(len(pub_calls), 1)
        self.assertEqual(pub_calls[0]["p_source_sha256"], expected_sha)

        # Verify pdf-indexer ASGI /wake enforces caller OIDC header & rejects ambient/mismatched headers
        now = 1_800_000_000.0
        oidc_cfg = VercelOidcConfig(
            issuer="https://oidc.vercel.com/nas-9c1f",
            audience="https://vercel.com/nas-9c1f",
            owner_id="team_test_owner",
            allowed_project_ids=frozenset({"prj_web_prod"}),
            allowed_environments=frozenset({"production"}),
        )
        valid_wake_jwt = _sign_rs256_jwt(
            {
                "iss": oidc_cfg.issuer,
                "aud": oidc_cfg.audience,
                "owner_id": "team_test_owner",
                "project_id": "prj_web_prod",
                "environment": "production",
                "iat": int(now) - 10,
                "exp": int(now) + 300,
            }
        )
        oidc_app = create_indexer_app(
            inbound_token=TEST_INDEXER_TOKEN,
            supervisor=sup_good,
            oidc_verifier=VercelOidcVerifier(oidc_cfg, jwks_fetcher=lambda _u: _TEST_JWKS, clock=lambda: now),
        )
        # Ambient x-vercel-oidc-token must be rejected
        code, _, _ = _asgi_call(
            oidc_app,
            "POST",
            "/wake",
            headers={
                "Authorization": f"Bearer {TEST_INDEXER_TOKEN}",
                "x-vercel-oidc-token": valid_wake_jwt,
                "Content-Type": "application/json",
            },
            body=b'{"max_jobs": 1}',
        )
        self.assertEqual(code, 401)
        # x-getstudy-caller-oidc-token alone succeeds
        code, _, _ = _asgi_call(
            oidc_app,
            "POST",
            "/wake",
            headers={
                "Authorization": f"Bearer {TEST_INDEXER_TOKEN}",
                "x-getstudy-caller-oidc-token": valid_wake_jwt,
                "Content-Type": "application/json",
            },
            body=b'{"max_jobs": 1}',
        )
        self.assertEqual(code, 200)
        # Mismatched dual headers fail closed
        code, _, _ = _asgi_call(
            oidc_app,
            "POST",
            "/wake",
            headers={
                "Authorization": f"Bearer {TEST_INDEXER_TOKEN}",
                "x-vercel-trusted-oidc-idp-token": "aaaaaaaa.bbbbbbbb.cccccccc",
                "x-getstudy-caller-oidc-token": valid_wake_jwt,
                "Content-Type": "application/json",
            },
            body=b'{"max_jobs": 1}',
        )
        self.assertEqual(code, 401)

        # Verify outbound pdf-indexer clients forward BOTH OIDC headers on remote HTTPS
        from pdf_indexer_server import BrokeredHttpClient, RemoteEmbeddingsClient, RemoteParserClient
        seen_headers: list[dict[str, str]] = []

        class _FakeResp:
            def __init__(self, data: bytes):
                self._data = data
                self.status = 200
                self.headers = {}
            def read(self, _n=-1):
                return self._data
            def __enter__(self):
                return self
            def __exit__(self, *_a):
                return False

        class _CaptureOpener:
            def __init__(self, body: bytes):
                self._body = body
            def open(self, req, timeout=None):
                seen_headers.append({k.lower(): v for k, v in req.header_items()})
                return _FakeResp(self._body)

        broker_c = BrokeredHttpClient("https://getstudy-app-xi.vercel.app", TEST_TOKEN, is_loopback=False)
        broker_c._opener = _CaptureOpener(b'{"data": true}')
        broker_c.rpc("is_pdf_ingestion_enabled", {}, oidc_token=valid_wake_jwt)

        parser_c = RemoteParserClient("https://getstudy-pdf-parser.vercel.app", TEST_TOKEN, is_loopback=False)
        parser_c._opener = _CaptureOpener(json.dumps({
            "source_sha256": expected_sha,
            "byte_length": 14,
            "result": {
                "pages": [{"page": 1, "width": 595, "height": 842, "rotation": 0, "regions": []}],
                "passages": [{"page_number": 1, "passage_number": 1, "passage": "ok", "extraction_method": "embedded_text"}],
            },
        }).encode("utf-8"))
        parser_c.parse(signed_url=VALID_SIGNED_URL, mime_type="application/pdf", oidc_token=valid_wake_jwt)

        emb_c = RemoteEmbeddingsClient("https://getstudy-embeddings.vercel.app", TEST_TOKEN, is_loopback=False)
        from embedding_constants import E5_MODEL, E5_REVISION
        emb_c._opener = _CaptureOpener(json.dumps({
            "model": E5_MODEL,
            "revision": E5_REVISION,
            "embeddings": [[1.0] + [0.0] * 383],
        }).encode("utf-8"))
        emb_c.embed_passages(["hello"], oidc_token=valid_wake_jwt)

        self.assertEqual(len(seen_headers), 3)
        for h in seen_headers:
            self.assertEqual(h.get("x-vercel-trusted-oidc-idp-token"), valid_wake_jwt)
            self.assertEqual(h.get("x-getstudy-caller-oidc-token"), valid_wake_jwt)

        # Verify loopback clients NEVER leak OIDC headers over plaintext HTTP
        seen_headers.clear()
        local_broker = BrokeredHttpClient("http://127.0.0.1:3000", TEST_TOKEN, is_loopback=True)
        local_broker._opener = _CaptureOpener(b'{"data": true}')
        local_broker.rpc("is_pdf_ingestion_enabled", {}, oidc_token=valid_wake_jwt)
        local_parser = RemoteParserClient("http://127.0.0.1:8092", TEST_TOKEN, is_loopback=True)
        local_parser._opener = _CaptureOpener(json.dumps({
            "source_sha256": expected_sha,
            "byte_length": 14,
            "result": {
                "pages": [{"page": 1, "width": 595, "height": 842, "rotation": 0, "regions": []}],
                "passages": [{"page_number": 1, "passage_number": 1, "passage": "ok", "extraction_method": "embedded_text"}],
            },
        }).encode("utf-8"))
        local_parser.parse(signed_url=VALID_SIGNED_URL, mime_type="application/pdf", oidc_token=valid_wake_jwt)
        local_emb = RemoteEmbeddingsClient("http://127.0.0.1:8091", TEST_TOKEN, is_loopback=True)
        local_emb._opener = _CaptureOpener(json.dumps({
            "model": E5_MODEL,
            "revision": E5_REVISION,
            "embeddings": [[1.0] + [0.0] * 383],
        }).encode("utf-8"))
        local_emb.embed_passages(["hello"], oidc_token=valid_wake_jwt)
        self.assertEqual(len(seen_headers), 3)
        for h in seen_headers:
            self.assertNotIn("x-vercel-trusted-oidc-idp-token", h)
            self.assertNotIn("x-getstudy-caller-oidc-token", h)

        # Verify safe non-PII error subcode classification never leaks raw stderr or URLs
        from pdf_parser_server import classify_pdf_decoder_error, run_isolated_decoder
        from unittest.mock import patch
        self.assertEqual(
            classify_pdf_decoder_error("PDF stream combines FlateDecode with an unsupported chained filter"),
            "pdf_chained_filter",
        )
        self.assertEqual(
            classify_pdf_decoder_error("PDF stream exceeds decompression safety limit"),
            "pdf_decompression_limit",
        )
        self.assertEqual(
            classify_pdf_decoder_error("PDF FlateDecode stream is corrupt or uses an unsupported predictor/encryption"),
            "pdf_flate_corrupt",
        )
        self.assertEqual(
            classify_pdf_decoder_error("https://sxysbynbptjfefjcdoow.supabase.co/storage?token=SECRET arbitrary text"),
            "pdf_unreadable",
        )

        # Verify run_isolated_decoder retains rolling stderr tail past >1 KiB of prior warnings
        import io
        from urllib.error import HTTPError as _HTTPError
        from parser_sandbox import PdfContentError as _PdfContentError

        class _FakeProc:
            def __init__(self):
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(b"")
                self.stderr = io.BytesIO((b"WARN: fontconfig noise\n" * 80) + b"PDF stream exceeds decompression safety limit")
                self.returncode = 2
                self.pid = 99999
            def wait(self, timeout=None):
                return 2
            def kill(self):
                pass

        with patch("pdf_parser_server.subprocess.Popen", return_value=_FakeProc()):
            with self.assertRaises(_PdfContentError) as cm:
                run_isolated_decoder(b"%PDF-1.4\n", "application/pdf")
        self.assertEqual(str(cm.exception), "pdf_decompression_limit")

        # Verify RemoteParserClient sanitizes 422 JSON subcodes and supervisor records them in metrics
        class _Err422Opener:
            def __init__(self, body: bytes):
                self._body = body
            def open(self, _req, timeout=None):
                raise _HTTPError(
                    "https://getstudy-pdf-parser.vercel.app/parse",
                    422,
                    "Unprocessable",
                    {},
                    io.BytesIO(self._body),
                )

        p422 = RemoteParserClient("https://getstudy-pdf-parser.vercel.app", TEST_TOKEN, is_loopback=False)
        p422._opener = _Err422Opener(b'{"error":"pdf_chained_filter"}')
        with self.assertRaises(_PdfContentError) as cm422:
            p422.parse(signed_url=VALID_SIGNED_URL, mime_type="application/pdf")
        self.assertEqual(str(cm422.exception), "pdf_chained_filter")

        p422._opener = _Err422Opener(b'{"error":"raw secret https://evil.example"}')
        with self.assertRaises(_PdfContentError) as cm_bad:
            p422.parse(signed_url=VALID_SIGNED_URL, mime_type="application/pdf")
        self.assertEqual(str(cm_bad.exception), "invalid_document_content")

        # Supervisor persists safe pdf_* error_code in record_pdf_index_metric and falls back to invalid_content otherwise
        for raised_msg, expected_metric_code in (("pdf_chained_filter", "pdf_chained_filter"), ("weird_error", "invalid_content")):
            rpc_calls.clear()

            class _FailingParser:
                def parse(self, **_kwargs):
                    raise _PdfContentError(raised_msg)

            sup_fail = PdfIndexerSupervisor(
                broker=FakeBroker(),
                parser=_FailingParser(),
                embeddings=None,
                allowed_storage_host=TEST_HOST,
                hash_verifier=lambda _u, **_k: (expected_sha, 14),
                worker_id="test-sup-err",
            )
            res_fail = sup_fail.process_one_job()
            self.assertEqual(res_fail["outcome"], "failed")
            self.assertEqual(res_fail["error_code"], expected_metric_code)
            metric_calls = [p for name, p in rpc_calls if name == "record_pdf_index_metric"]
            self.assertEqual(len(metric_calls), 1)
            self.assertEqual(metric_calls[0]["p_error_code"], expected_metric_code)

    def test_service_directories_in_sync_and_indexer_has_zero_parser_deps(self):
        parser_dir = REPO_ROOT / "services" / "pdf-parser"
        indexer_dir = REPO_ROOT / "services" / "pdf-indexer"

        for name in (
            "document_types.py",
            "document_http.py",
            "parser_sandbox.py",
            "extract_document.py",
            "pdf_decode_launcher.py",
            "vercel_oidc_auth.py",
            "pdf_parser_server.py",
            "pdf-indexer-requirements.txt",
        ):
            self.assertEqual(
                (REPO_ROOT / "scripts" / name).read_text(encoding="utf-8"),
                (parser_dir / name).read_text(encoding="utf-8"),
                f"services/pdf-parser/{name} out of sync with scripts/{name}",
            )

        for name in (
            "document_types.py",
            "document_http.py",
            "embedding_constants.py",
            "parser_sandbox.py",
            "vercel_oidc_auth.py",
            "pdf_indexer_server.py",
        ):
            self.assertEqual(
                (REPO_ROOT / "scripts" / name).read_text(encoding="utf-8"),
                (indexer_dir / name).read_text(encoding="utf-8"),
                f"services/pdf-indexer/{name} out of sync with scripts/{name}",
            )

        # Trust boundary proof: pdf-indexer must NEVER install or copy extract_document.py, pypdfium2, pillow, or tesseract
        self.assertFalse((indexer_dir / "extract_document.py").exists())
        dockerfile_instructions = "\n".join(
            line for line in (indexer_dir / "Dockerfile.vercel").read_text(encoding="utf-8").splitlines()
            if not line.lstrip().startswith("#")
        ).lower()
        reqs = (indexer_dir / "requirements.txt").read_text(encoding="utf-8").lower()
        for forbidden in ("tesseract", "pypdfium", "pillow", "torch", "extract_document"):
            self.assertNotIn(forbidden, dockerfile_instructions)
            self.assertNotIn(forbidden, reqs)

    def test_gzip_bomb_rejected_without_unbounded_expansion(self):
        # 2 MiB of zeros compresses to ~2 KiB; cap at 16 KiB must reject cleanly with PdfContentError
        bomb = gzip.compress(b"0" * (2 * 1024 * 1024))
        self.assertLess(len(bomb), 10_000)
        with self.assertRaises(PdfContentError):
            _decompress_gzip_bounded(bomb, 16_384)
        valid = gzip.compress(b'{"ok":true}')
        self.assertEqual(_decompress_gzip_bounded(valid, 16_384), b'{"ok":true}')

    def test_fail_closed_allowlists_and_startup_storage_host_and_404_classification(self):
        # Non-loopback remote origin without allowlist MUST fail closed
        with self.assertRaises(ValueError):
            _validate_service_origin("https://getstudy-pdf-parser.vercel.app", "GETSTUDY_PDF_PARSER_URL", allowed_hosts=None)
        # Startup storage host validation
        with self.assertRaises(ValueError):
            PdfIndexerSupervisor(
                broker=BrokeredHttpClient("http://127.0.0.1:3000", TEST_TOKEN, is_loopback=True),
                parser=None,
                embeddings=None,
                allowed_storage_host="",
            )

        # Broker 404 classification: source_unavailable -> FileNotFoundError; auth not_found -> RuntimeError
        from io import BytesIO
        from urllib.error import HTTPError

        class FakeOpener:
            def __init__(self, body: bytes):
                self.body = body

            def open(self, _req, timeout=30):
                raise HTTPError("http://127.0.0.1/api", 404, "Not Found", {}, BytesIO(self.body))

        broker = BrokeredHttpClient("http://127.0.0.1:3000", TEST_TOKEN, is_loopback=True)
        broker._opener = FakeOpener(b'{"error":"source_unavailable"}')
        with self.assertRaises(FileNotFoundError):
            broker.mint_signed_url(1, 1, "22222222-2222-4222-8222-222222222222")

        broker._opener = FakeOpener(b'{"error":"not_found"}')
        with self.assertRaises(RuntimeError):
            broker.mint_signed_url(1, 1, "22222222-2222-4222-8222-222222222222")


if __name__ == "__main__":
    unittest.main()
