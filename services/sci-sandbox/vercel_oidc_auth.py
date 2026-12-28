"""Pure-stdlib Vercel OIDC RS256 JWT verifier for isolated Python services (PR A1).

Security contract:
  - Enforces HTTPS-only issuer matching `https://oidc.vercel.com/<scope>` (no SSRF, no redirects).
  - Verifies RS256 (RSA PKCS#1 v1.5 + SHA-256) signatures using exact full-modulus RFC 8017
    constant-time byte comparison (`hmac.compare_digest`), rejecting `alg != "RS256"`, weak keys
    (< 2048 bits or e < 65537), expired tokens, future `nbf`, and any claim mismatch.
  - Enforces exact `iss`, `aud`, `owner_id`, `project_id` allowlist, and `environment` allowlist
    (e.g. `production` only, cryptographically blocking Preview/Development tokens).
  - Fails closed on partial env configuration, JWKS network errors, or oversized JWKS (> 64 KiB).
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
import re
import threading
import time
from typing import Any, Callable
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

MAX_JWT_CHARS = 8_192
MAX_JWKS_BYTES = 65_536
JWKS_CACHE_TTL_SEC = 600.0
JWKS_MIN_REFRESH_INTERVAL_SEC = 60.0
CLOCK_SKEW_SEC = 30
MIN_RSA_BITS = 2048
MAX_RSA_BITS = 4096
MIN_RSA_EXP = 65537

# RFC 8017 §9.2 ASN.1 DigestInfo prefix for SHA-256
_SHA256_DIGEST_INFO_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")
_ISSUER_PATH_RE = re.compile(r"^/[A-Za-z0-9._-]{1,120}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_ALLOWED_ENV_NAMES = frozenset({"production", "preview", "development", "staging"})

CALLER_OIDC_HEADER = "x-getstudy-caller-oidc-token"
TRUSTED_SOURCES_OIDC_HEADER = "x-vercel-trusted-oidc-idp-token"


class OidcAuthError(ValueError):
    """Raised whenever an incoming OIDC JWT fails cryptographic or policy validation."""


def _read_single_header(headers: Any, name: str) -> str | None:
    if hasattr(headers, "getlist"):
        values = headers.getlist(name)
        if len(values) > 1:
            raise OidcAuthError("duplicate_oidc_header")
        return values[0] if values else None
    val = headers.get(name)
    return val if isinstance(val, str) else None


def extract_caller_oidc_token(headers: Any) -> str:
    """Extract caller OIDC JWT from custom app header or Vercel Trusted Sources header.

    Vercel Edge validates and strips `x-vercel-trusted-oidc-idp-token` before forwarding
    to protected backends, so callers forward the identical JWT in `x-getstudy-caller-oidc-token`.
    Security invariants:
      - NEVER falls back to ambient `x-vercel-oidc-token` (receiver's own identity).
      - Rejects duplicate occurrences of either OIDC header fail-closed (`duplicate_oidc_header`).
      - Preserves raw header values without stripping so whitespace/control-char padding fails
        closed in `VercelOidcVerifier.verify()`.
      - If BOTH headers are present (even empty/whitespace), they MUST match byte-for-byte in
        constant time (`mismatched_oidc_headers`).
    """
    app_tok = _read_single_header(headers, CALLER_OIDC_HEADER)
    edge_tok = _read_single_header(headers, TRUSTED_SOURCES_OIDC_HEADER)
    if app_tok is not None and edge_tok is not None:
        if not hmac.compare_digest(app_tok.encode("utf-8"), edge_tok.encode("utf-8")):
            raise OidcAuthError("mismatched_oidc_headers")
        return app_tok
    if app_tok is not None:
        return app_tok
    if edge_tok is not None:
        return edge_tok
    return ""


class _NoRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise OidcAuthError("jwks_redirect_forbidden")


@dataclass(frozen=True)
class VercelOidcConfig:
    issuer: str
    audience: str
    owner_id: str
    allowed_project_ids: frozenset[str]
    allowed_environments: frozenset[str]

    @property
    def jwks_url(self) -> str:
        return self.issuer.rstrip("/") + "/.well-known/jwks"


def _validate_vercel_issuer(raw: str) -> str:
    issuer = raw.strip().rstrip("/")
    parsed = urlparse(issuer)
    if (
        parsed.scheme != "https"
        or parsed.hostname != "oidc.vercel.com"
        or parsed.port is not None
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or not _ISSUER_PATH_RE.match(parsed.path or "")
    ):
        raise ValueError("GETSTUDY_OIDC_ALLOWED_ISSUER must be https://oidc.vercel.com/<team>")
    return issuer


def _validate_vercel_audience(raw: str) -> str:
    aud = raw.strip().rstrip("/")
    parsed = urlparse(aud)
    if (
        parsed.scheme != "https"
        or parsed.hostname != "vercel.com"
        or parsed.port is not None
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or not _ISSUER_PATH_RE.match(parsed.path or "")
    ):
        raise ValueError("GETSTUDY_OIDC_ALLOWED_AUDIENCE must be https://vercel.com/<team>")
    return aud


def _parse_csv_set(raw: str, name: str) -> frozenset[str]:
    values = [item.strip() for item in raw.split(",") if item.strip()]
    if not values:
        raise ValueError(f"{name} must specify at least one value")
    for item in values:
        if not _SAFE_ID_RE.match(item):
            raise ValueError(f"{name} contains invalid identifier")
    return frozenset(values)


def parse_vercel_oidc_config(env: dict[str, str] | Any) -> VercelOidcConfig | None:
    """Parse OIDC verification config from environment; returns None ONLY when all keys are unset."""
    keys = (
        "GETSTUDY_OIDC_ALLOWED_ISSUER",
        "GETSTUDY_OIDC_ALLOWED_AUDIENCE",
        "GETSTUDY_OIDC_ALLOWED_OWNER_ID",
        "GETSTUDY_OIDC_ALLOWED_PROJECT_IDS",
        "GETSTUDY_OIDC_ALLOWED_ENVIRONMENT",
    )
    present = {k: (env.get(k) or "").strip() for k in keys}
    if not any(present.values()):
        return None
    missing = [k for k, v in present.items() if not v]
    if missing:
        raise ValueError(f"Incomplete OIDC configuration; missing: {', '.join(missing)}")

    issuer = _validate_vercel_issuer(present["GETSTUDY_OIDC_ALLOWED_ISSUER"])
    audience = _validate_vercel_audience(present["GETSTUDY_OIDC_ALLOWED_AUDIENCE"])
    owner_id = present["GETSTUDY_OIDC_ALLOWED_OWNER_ID"]
    if not _SAFE_ID_RE.match(owner_id):
        raise ValueError("GETSTUDY_OIDC_ALLOWED_OWNER_ID is invalid")
    project_ids = _parse_csv_set(present["GETSTUDY_OIDC_ALLOWED_PROJECT_IDS"], "GETSTUDY_OIDC_ALLOWED_PROJECT_IDS")
    environments = frozenset(
        item.lower() for item in _parse_csv_set(present["GETSTUDY_OIDC_ALLOWED_ENVIRONMENT"], "GETSTUDY_OIDC_ALLOWED_ENVIRONMENT")
    )
    if not environments.issubset(_ALLOWED_ENV_NAMES):
        raise ValueError("GETSTUDY_OIDC_ALLOWED_ENVIRONMENT contains unsupported environment")

    return VercelOidcConfig(
        issuer=issuer,
        audience=audience,
        owner_id=owner_id,
        allowed_project_ids=project_ids,
        allowed_environments=environments,
    )


def _b64url_decode(segment: str) -> bytes:
    if not segment or not segment.isascii():
        raise OidcAuthError("invalid_base64url")
    pad = "=" * ((4 - len(segment) % 4) % 4)
    try:
        return base64.urlsafe_b64decode(segment + pad)
    except Exception as exc:
        raise OidcAuthError("invalid_base64url") from exc


def _default_fetch_jwks(jwks_url: str) -> dict[str, Any]:
    opener = build_opener(_NoRedirectHandler())
    req = Request(jwks_url, headers={"Accept": "application/json", "User-Agent": "GetStudy-OIDC-Verifier/1"})
    with opener.open(req, timeout=4.0) as resp:
        if getattr(resp, "status", 200) != 200:
            raise OidcAuthError("jwks_http_error")
        raw = resp.read(MAX_JWKS_BYTES + 1)
    if len(raw) > MAX_JWKS_BYTES:
        raise OidcAuthError("jwks_too_large")
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise OidcAuthError("jwks_invalid_json") from exc
    if not isinstance(data, dict) or not isinstance(data.get("keys"), list):
        raise OidcAuthError("jwks_invalid_schema")
    return data


def _extract_rsa_keys(jwks: dict[str, Any]) -> dict[str, tuple[int, int]]:
    keys: dict[str, tuple[int, int]] = {}
    for item in jwks.get("keys", []):
        if not isinstance(item, dict):
            continue
        if item.get("kty") != "RSA":
            continue
        if item.get("alg") not in (None, "RS256"):
            continue
        if item.get("use") not in (None, "sig"):
            continue
        kid = item.get("kid")
        n_b64 = item.get("n")
        e_b64 = item.get("e")
        if not (isinstance(kid, str) and kid and isinstance(n_b64, str) and isinstance(e_b64, str)):
            continue
        try:
            n = int.from_bytes(_b64url_decode(n_b64), "big")
            e = int.from_bytes(_b64url_decode(e_b64), "big")
        except OidcAuthError:
            continue
        if not (MIN_RSA_BITS <= n.bit_length() <= MAX_RSA_BITS):
            continue
        if e < MIN_RSA_EXP or e % 2 == 0 or e >= n:
            continue
        keys[kid] = (n, e)
    return keys


def _verify_rs256_signature(signing_input: bytes, signature: bytes, n: int, e: int) -> bool:
    k = (n.bit_length() + 7) // 8
    if len(signature) != k:
        return False
    sig_int = int.from_bytes(signature, "big")
    if sig_int >= n:
        return False
    em_int = pow(sig_int, e, n)
    actual_em = em_int.to_bytes(k, "big")
    digest = hashlib.sha256(signing_input).digest()
    t = _SHA256_DIGEST_INFO_PREFIX + digest
    ps_len = k - len(t) - 3
    if ps_len < 8:
        return False
    expected_em = b"\x00\x01" + (b"\xff" * ps_len) + b"\x00" + t
    return hmac.compare_digest(actual_em, expected_em)


class VercelOidcVerifier:
    def __init__(
        self,
        config: VercelOidcConfig,
        *,
        jwks_fetcher: Callable[[str], dict[str, Any]] | None = None,
        clock: Callable[[], float] | None = None,
    ):
        self.config = config
        self._fetch_jwks = jwks_fetcher or _default_fetch_jwks
        self._clock = clock or time.time
        self._lock = threading.Lock()
        self._keys: dict[str, tuple[int, int]] = {}
        self._fetched_at: float = 0.0

    def _get_key(self, kid: str) -> tuple[int, int]:
        now = self._clock()
        with self._lock:
            cache_fresh = bool(self._keys) and (now - self._fetched_at) < JWKS_CACHE_TTL_SEC
            if cache_fresh and kid in self._keys:
                return self._keys[kid]
            can_refresh = (not self._keys) or (now - self._fetched_at) >= JWKS_MIN_REFRESH_INTERVAL_SEC
            if not can_refresh:
                raise OidcAuthError("unknown_kid")
            try:
                jwks = self._fetch_jwks(self.config.jwks_url)
                parsed = _extract_rsa_keys(jwks)
            except OidcAuthError:
                raise
            except Exception as exc:
                raise OidcAuthError("jwks_fetch_failed") from exc
            if not parsed:
                raise OidcAuthError("jwks_empty")
            self._keys = parsed
            self._fetched_at = now
            if kid not in self._keys:
                raise OidcAuthError("unknown_kid")
            return self._keys[kid]

    def verify(self, raw_token: str) -> dict[str, Any]:
        if not isinstance(raw_token, str):
            raise OidcAuthError("missing_token")
        token = raw_token.strip()
        if not token or len(token) > MAX_JWT_CHARS or token != raw_token:
            raise OidcAuthError("invalid_token_format")
        parts = token.split(".")
        if len(parts) != 3:
            raise OidcAuthError("invalid_jwt_segments")
        header_b64, payload_b64, sig_b64 = parts

        try:
            header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
            claims = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        except OidcAuthError:
            raise
        except Exception as exc:
            raise OidcAuthError("invalid_jwt_json") from exc

        if not isinstance(header, dict) or not isinstance(claims, dict):
            raise OidcAuthError("invalid_jwt_object")
        if header.get("alg") != "RS256":
            raise OidcAuthError("disallowed_alg")
        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            raise OidcAuthError("missing_kid")

        signature = _b64url_decode(sig_b64)
        n, e = self._get_key(kid)
        signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
        if not _verify_rs256_signature(signing_input, signature, n, e):
            raise OidcAuthError("invalid_signature")

        now = self._clock()
        exp = claims.get("exp")
        nbf = claims.get("nbf")
        iat = claims.get("iat")
        if type(exp) not in (int, float) or now > float(exp) + CLOCK_SKEW_SEC:
            raise OidcAuthError("token_expired")
        if nbf is not None and (type(nbf) not in (int, float) or now + CLOCK_SKEW_SEC < float(nbf)):
            raise OidcAuthError("token_not_yet_valid")
        if iat is not None and (type(iat) not in (int, float) or float(iat) > now + CLOCK_SKEW_SEC):
            raise OidcAuthError("token_iat_in_future")

        if claims.get("iss") != self.config.issuer:
            raise OidcAuthError("issuer_mismatch")
        aud = claims.get("aud")
        aud_ok = (aud == self.config.audience) or (isinstance(aud, list) and self.config.audience in aud)
        if not aud_ok:
            raise OidcAuthError("audience_mismatch")
        if claims.get("owner_id") != self.config.owner_id:
            raise OidcAuthError("owner_mismatch")
        if claims.get("project_id") not in self.config.allowed_project_ids:
            raise OidcAuthError("project_mismatch")
        env_claim = claims.get("environment")
        if not isinstance(env_claim, str) or env_claim.lower() not in self.config.allowed_environments:
            raise OidcAuthError("environment_mismatch")

        return claims
