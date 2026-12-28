"""Unit tests for pure-stdlib Vercel RS256 OIDC JWT verification and embedding_server_v2 dual-factor auth (PR A1)."""

import asyncio
import base64
import hashlib
import json
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embedding_server_v2
import vercel_oidc_auth


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _int_to_b64u(val: int, length: int | None = None) -> str:
    if length is None:
        length = max(1, (val.bit_length() + 7) // 8)
    return _b64u(val.to_bytes(length, "big"))


def _make_test_rsa_2048():
    """Deterministic 2048-bit RSA test keypair using probable primes (unit-test only, never for production)."""
    def is_probable_prime(n: int) -> bool:
        if n < 2 or n % 2 == 0:
            return n == 2
        d, s = n - 1, 0
        while d % 2 == 0:
            d //= 2
            s += 1
        for a in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37):
            if a >= n:
                continue
            x = pow(a, d, n)
            if x == 1 or x == n - 1:
                continue
            for _ in range(s - 1):
                x = pow(x, 2, n)
                if x == n - 1:
                    break
            else:
                return False
        return True

    def next_prime(seed_label: bytes) -> int:
        raw = b"".join(hashlib.sha256(seed_label + i.to_bytes(2, "big")).digest() for i in range(4))
        cand = int.from_bytes(raw, "big") | (3 << 1022) | 1
        while not is_probable_prime(cand):
            cand += 2
        return cand

    p = next_prime(b"getstudy-a1-rsa-test-p-v1")
    q = next_prime(b"getstudy-a1-rsa-test-q-v1")
    n = p * q
    e = 65537
    phi = (p - 1) * (q - 1)
    d = pow(e, -1, phi)
    return n, e, d


_TEST_N, _TEST_E, _TEST_D = _make_test_rsa_2048()
_TEST_KID = "test-kid-2026-a1"
_TEST_JWKS = {
    "keys": [
        {
            "kty": "RSA",
            "alg": "RS256",
            "use": "sig",
            "kid": _TEST_KID,
            "n": _int_to_b64u(_TEST_N, 256),
            "e": _int_to_b64u(_TEST_E),
        }
    ]
}


def _sign_rs256_jwt(payload: dict, *, alg: str = "RS256", kid: str = _TEST_KID, bad_sig: bool = False) -> str:
    header_b64 = _b64u(json.dumps({"alg": alg, "typ": "JWT", "kid": kid}, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _b64u(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    digest = hashlib.sha256(signing_input).digest()
    asn1_prefix = bytes.fromhex("3031300d060960864801650304020105000420")
    t = asn1_prefix + digest
    k = (_TEST_N.bit_length() + 7) // 8
    ps_len = k - len(t) - 3
    em = b"\x00\x01" + (b"\xff" * ps_len) + b"\x00" + t
    sig_int = pow(int.from_bytes(em, "big"), _TEST_D, _TEST_N)
    sig_bytes = bytearray(sig_int.to_bytes(k, "big"))
    if bad_sig:
        sig_bytes[-1] ^= 0xFF
    return f"{header_b64}.{payload_b64}.{_b64u(bytes(sig_bytes))}"


async def _asgi_call(app, method: str, path: str, headers: dict[str, str] | None = None, body: bytes = b""):
    """Direct in-process ASGI invocation (zero TCP sockets, zero Windows RST flakes)."""
    raw_headers = []
    hdrs = dict(headers or {})
    if body and "content-length" not in {k.lower() for k in hdrs}:
        hdrs["content-length"] = str(len(body))
    for k, v in hdrs.items():
        raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": raw_headers,
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 80),
    }

    sent_body = False
    status_code = 500
    resp_chunks: list[bytes] = []

    async def receive():
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = message["status"]
        elif message["type"] == "http.response.body":
            resp_chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    return status_code, b"".join(resp_chunks)


class VercelOidcAuthTests(unittest.TestCase):
    def _make_config(self):
        return vercel_oidc_auth.VercelOidcConfig(
            issuer="https://oidc.vercel.com/nas-9c1f",
            audience="https://vercel.com/nas-9c1f",
            owner_id="team_EMK7AHQzxkwI5qVtjdYhJuRg",
            allowed_project_ids=frozenset({"prj_0TWdvJZh2o741Y8ja27psDxBRx77"}),
            allowed_environments=frozenset({"production"}),
        )

    def _valid_claims(self, **overrides):
        now = int(time.time())
        base = {
            "iss": "https://oidc.vercel.com/nas-9c1f",
            "aud": "https://vercel.com/nas-9c1f",
            "sub": "owner:nas-9c1f:project:getstudy-app:environment:production",
            "owner_id": "team_EMK7AHQzxkwI5qVtjdYhJuRg",
            "project_id": "prj_0TWdvJZh2o741Y8ja27psDxBRx77",
            "environment": "production",
            "iat": now - 10,
            "nbf": now - 10,
            "exp": now + 3600,
        }
        base.update(overrides)
        return base

    def test_accepts_valid_production_rs256_token(self):
        verifier = vercel_oidc_auth.VercelOidcVerifier(
            self._make_config(),
            jwks_fetcher=lambda _url: _TEST_JWKS,
        )
        token = _sign_rs256_jwt(self._valid_claims())
        claims = verifier.verify(token)
        self.assertEqual(claims["environment"], "production")
        self.assertEqual(claims["project_id"], "prj_0TWdvJZh2o741Y8ja27psDxBRx77")

    def test_rejects_preview_and_development_tokens_against_production_policy(self):
        verifier = vercel_oidc_auth.VercelOidcVerifier(
            self._make_config(),
            jwks_fetcher=lambda _url: _TEST_JWKS,
        )
        for bad_env in ("preview", "development", "staging"):
            tok = _sign_rs256_jwt(self._valid_claims(environment=bad_env))
            with self.assertRaises(vercel_oidc_auth.OidcAuthError):
                verifier.verify(tok)

    def test_rejects_wrong_project_owner_aud_iss_expired_nbf_iat_alg_and_bad_sig(self):
        verifier = vercel_oidc_auth.VercelOidcVerifier(
            self._make_config(),
            jwks_fetcher=lambda _url: _TEST_JWKS,
        )
        now = int(time.time())
        bad_tokens = [
            "",
            "not-a-jwt",
            _sign_rs256_jwt(self._valid_claims(project_id="prj_other_project")),
            _sign_rs256_jwt(self._valid_claims(owner_id="team_other")),
            _sign_rs256_jwt(self._valid_claims(aud="https://vercel.com/other")),
            _sign_rs256_jwt(self._valid_claims(iss="https://oidc.vercel.com/other")),
            _sign_rs256_jwt(self._valid_claims(exp=now - 120)),
            _sign_rs256_jwt(self._valid_claims(nbf=now + 120)),
            _sign_rs256_jwt(self._valid_claims(iat=now + 120)),
            _sign_rs256_jwt(self._valid_claims(), alg="none"),
            _sign_rs256_jwt(self._valid_claims(), alg="HS256"),
            _sign_rs256_jwt(self._valid_claims(), bad_sig=True),
        ]
        for tok in bad_tokens:
            with self.assertRaises(vercel_oidc_auth.OidcAuthError):
                verifier.verify(tok)

    def test_rejects_weak_rsa_key_and_jwks_redirect_errors(self):
        weak_jwks = {
            "keys": [
                {
                    "kty": "RSA",
                    "alg": "RS256",
                    "kid": _TEST_KID,
                    "n": _int_to_b64u((1 << 1023) | 1, 128),  # < 2048 bits
                    "e": _int_to_b64u(65537),
                }
            ]
        }
        self.assertEqual(vercel_oidc_auth._extract_rsa_keys(weak_jwks), {})

        weak_exp_jwks = {
            "keys": [
                {
                    "kty": "RSA",
                    "alg": "RS256",
                    "kid": _TEST_KID,
                    "n": _int_to_b64u(_TEST_N, 256),
                    "e": _int_to_b64u(3),  # < 65537
                }
            ]
        }
        self.assertEqual(vercel_oidc_auth._extract_rsa_keys(weak_exp_jwks), {})

        handler = vercel_oidc_auth._NoRedirectHandler()
        with self.assertRaisesRegex(vercel_oidc_auth.OidcAuthError, "jwks_redirect_forbidden"):
            handler.redirect_request(None, None, 302, "Found", {}, "https://evil.example/jwks")

    def test_parse_config_rejects_non_vercel_issuer_and_partial_config(self):
        self.assertIsNone(vercel_oidc_auth.parse_vercel_oidc_config({}))
        with self.assertRaises(ValueError):
            vercel_oidc_auth.parse_vercel_oidc_config(
                {
                    "GETSTUDY_OIDC_ALLOWED_ISSUER": "https://evil.example.com/oidc",
                    "GETSTUDY_OIDC_ALLOWED_AUDIENCE": "https://vercel.com/nas-9c1f",
                    "GETSTUDY_OIDC_ALLOWED_OWNER_ID": "team_EMK7AHQzxkwI5qVtjdYhJuRg",
                    "GETSTUDY_OIDC_ALLOWED_PROJECT_IDS": "prj_0TWdvJZh2o741Y8ja27psDxBRx77",
                    "GETSTUDY_OIDC_ALLOWED_ENVIRONMENT": "production",
                }
            )
        with self.assertRaises(ValueError):
            vercel_oidc_auth.parse_vercel_oidc_config(
                {"GETSTUDY_OIDC_ALLOWED_ISSUER": "https://oidc.vercel.com/nas-9c1f"}
            )

    def test_embedding_server_v2_enforces_dual_bearer_and_oidc_strict_header_and_minimal_healthz(self):
        class _FakeBackend:
            name = "fake-oidc-unit"

            def encode_queries(self, texts):
                return [[1.0 / (384 ** 0.5)] * 384 for _ in texts], [False for _ in texts]

            def encode_passages(self, texts):
                return [[1.0 / (384 ** 0.5)] * 384 for _ in texts], [False for _ in texts]

        token = "dual-auth-valid-bearer-token-0123456789"
        verifier = vercel_oidc_auth.VercelOidcVerifier(
            self._make_config(),
            jwks_fetcher=lambda _url: _TEST_JWKS,
        )
        app = embedding_server_v2.create_app(_FakeBackend(), token, oidc_verifier=verifier)
        body = json.dumps({"question": "Dérivée"}).encode("utf-8")
        prod_jwt = _sign_rs256_jwt(self._valid_claims(environment="production"))
        preview_jwt = _sign_rs256_jwt(self._valid_claims(environment="preview"))

        async def run_suite():
            # Trigger FastAPI startup/shutdown lifespan cleanly
            await app.router.startup()
            try:
                st, raw = await _asgi_call(app, "GET", "/healthz")
                self.assertEqual(st, 200)
                self.assertEqual(json.loads(raw.decode("utf-8")), {"ok": True})

                # Missing OIDC header rejected even with valid Bearer
                st, _ = await _asgi_call(
                    app, "POST", "/embed",
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
                    body=body,
                )
                self.assertEqual(st, 401)

                # Ambient x-vercel-oidc-token MUST NOT substitute for x-vercel-trusted-oidc-idp-token (F2)
                st, _ = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                        "x-vercel-oidc-token": prod_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 401)

                # Preview OIDC token rejected against Production policy
                st, _ = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                        "x-vercel-trusted-oidc-idp-token": preview_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 401)

                # Wrong Bearer rejected even with valid Production OIDC
                st, _ = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": "Bearer wrong-token-0123456789abcdef",
                        "x-vercel-trusted-oidc-idp-token": prod_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 401)

                # Valid Bearer + valid Production Trusted Sources OIDC succeeds
                st, raw = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                        "x-vercel-trusted-oidc-idp-token": prod_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 200)
                parsed = json.loads(raw.decode("utf-8"))
                self.assertEqual(len(parsed["embedding"]), 384)

                # Valid Bearer + x-getstudy-caller-oidc-token alone succeeds (Vercel Edge strips x-vercel-trusted-oidc-idp-token)
                st, raw = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                        "x-getstudy-caller-oidc-token": prod_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 200)
                self.assertEqual(len(json.loads(raw.decode("utf-8"))["embedding"]), 384)

                # Matching dual OIDC headers succeed
                st, raw = await _asgi_call(
                    app, "POST", "/embed",
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {token}",
                        "x-vercel-trusted-oidc-idp-token": prod_jwt,
                        "x-getstudy-caller-oidc-token": prod_jwt,
                    },
                    body=body,
                )
                self.assertEqual(st, 200)
                self.assertEqual(len(json.loads(raw.decode("utf-8"))["embedding"]), 384)

                # Mismatched dual OIDC headers (including whitespace-only/empty companion) MUST fail closed with 401
                for bad_dual in (
                    {"x-vercel-trusted-oidc-idp-token": preview_jwt, "x-getstudy-caller-oidc-token": prod_jwt},
                    {"x-vercel-trusted-oidc-idp-token": prod_jwt, "x-getstudy-caller-oidc-token": "   "},
                    {"x-vercel-trusted-oidc-idp-token": prod_jwt, "x-getstudy-caller-oidc-token": ""},
                ):
                    st, _ = await _asgi_call(
                        app, "POST", "/embed",
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {token}",
                            **bad_dual,
                        },
                        body=body,
                    )
                    self.assertEqual(st, 401)

                # Leading/trailing whitespace or control whitespace MUST fail closed (no silent stripping)
                for padded in (f" {prod_jwt}", f"{prod_jwt} ", f"\x0b{prod_jwt}", f"{prod_jwt}\x0c"):
                    st, _ = await _asgi_call(
                        app, "POST", "/embed",
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": f"Bearer {token}",
                            "x-getstudy-caller-oidc-token": padded,
                        },
                        body=body,
                    )
                    self.assertEqual(st, 401)

                # Duplicate OIDC headers in Starlette/ASGI multimap MUST fail closed (empty-first or repeated)
                from starlette.datastructures import Headers as StarletteHeaders
                from vercel_oidc_auth import OidcAuthError as _OidcAuthError, extract_caller_oidc_token
                dup_empty_first = StarletteHeaders(raw=[
                    (b"x-getstudy-caller-oidc-token", b""),
                    (b"x-getstudy-caller-oidc-token", preview_jwt.encode("ascii")),
                    (b"x-vercel-trusted-oidc-idp-token", prod_jwt.encode("ascii")),
                ])
                with self.assertRaises(_OidcAuthError):
                    extract_caller_oidc_token(dup_empty_first)
                dup_repeated_valid = StarletteHeaders(raw=[
                    (b"x-getstudy-caller-oidc-token", prod_jwt.encode("ascii")),
                    (b"x-getstudy-caller-oidc-token", preview_jwt.encode("ascii")),
                ])
                with self.assertRaises(_OidcAuthError):
                    extract_caller_oidc_token(dup_repeated_valid)
                dup_edge_repeated = StarletteHeaders(raw=[
                    (b"x-vercel-trusted-oidc-idp-token", prod_jwt.encode("ascii")),
                    (b"x-vercel-trusted-oidc-idp-token", preview_jwt.encode("ascii")),
                ])
                with self.assertRaises(_OidcAuthError):
                    extract_caller_oidc_token(dup_edge_repeated)
            finally:
                await app.router.shutdown()

        asyncio.run(run_suite())

    def test_services_embeddings_directory_is_in_sync_with_scripts(self):
        repo_root = Path(__file__).resolve().parent.parent
        svc_dir = repo_root / "services" / "embeddings"
        for fname in (
            "embedding_constants.py",
            "export_e5_onnx.py",
            "verify_onnx_artifact.py",
            "vercel_oidc_auth.py",
            "embedding_server_v2.py",
        ):
            src = (repo_root / "scripts" / fname).read_text(encoding="utf-8")
            dst = (svc_dir / fname).read_text(encoding="utf-8")
            self.assertEqual(src, dst, f"services/embeddings/{fname} drifted from scripts/{fname}")
        self.assertEqual(
            (repo_root / "scripts" / "embeddings-onnx-requirements.txt").read_text(encoding="utf-8"),
            (svc_dir / "requirements.txt").read_text(encoding="utf-8"),
            "services/embeddings/requirements.txt drifted from scripts/embeddings-onnx-requirements.txt",
        )


if __name__ == "__main__":
    unittest.main()
