"""PR B1 offline tests: isolated scientific sandbox launcher, HTTP server (ASGI),
OIDC dual-factor auth, 429 concurrency backpressure, 504 timeout, implicit AST domain
enforcement across all check kinds, contract binding, service sync, and Tunisian Bac STEM eval."""

from __future__ import annotations

import asyncio
from hashlib import sha256
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sci_sandbox_server import create_app, run_isolated_scientific_check
from scientific_sandbox import execute_sandbox_request
from test_vercel_oidc_auth import _TEST_JWKS, _sign_rs256_jwt
from vercel_oidc_auth import VercelOidcConfig, VercelOidcVerifier

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
FIXTURE_PATH = os.path.join(SCRIPT_DIR, "fixtures", "tunisian-bac-stem-eval.json")
SERVICE_DIR = os.path.join(REPO_ROOT, "services", "sci-sandbox")
TEST_TOKEN = "sci-sandbox-test-token-0123456789abcdef"


def _asgi_call(
    app,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
) -> tuple[int, dict[str, str], bytes]:
    async def _run():
        return await _asgi_call_async(app, method, path, headers=headers, body=body)

    return asyncio.run(_run())


async def _asgi_call_async(
    app,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
) -> tuple[int, dict[str, str], bytes]:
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


class SciSandboxServiceAndEvalTests(unittest.TestCase):
    def test_tunisian_bac_stem_eval_dataset_zero_false_passes(self):
        with open(FIXTURE_PATH, "r", encoding="utf-8") as fh:
            dataset = json.load(fh)
        cases = dataset["cases"]
        self.assertGreaterEqual(len(cases), 18)

        false_passes = []
        for case in cases:
            req = dict(case["request"])
            req["problemDigest"] = sha256(case["id"].encode("utf-8")).hexdigest()
            req["answerRevisionDigest"] = sha256(f"rev:{case['id']}".encode("utf-8")).hexdigest()
            req["originalProblemRef"] = f"bac:{case['id']}"

            res = execute_sandbox_request(req)
            if case["expectedStatus"] == "failed" and res["status"] == "passed":
                false_passes.append(case["id"])
            self.assertEqual(
                res["status"],
                case["expectedStatus"],
                f"Case {case['id']} ({case['promptSummary']}): expected {case['expectedStatus']}, got {res}",
            )
            self.assertEqual(res.get("contractBinding", {}).get("problemDigest"), req["problemDigest"])
            self.assertEqual(res.get("contractBinding", {}).get("answerRevisionDigest"), req["answerRevisionDigest"])
            self.assertEqual(res.get("contractBinding", {}).get("originalProblemRef"), req["originalProblemRef"])
            self.assertEqual(len(res["receiptDigest"]), 64)

        self.assertEqual(false_passes, [], f"Zero false passes allowed on Tunisian Bac domain traps: {false_passes}")

    def test_implicit_ast_domain_enforced_across_symbolic_numerical_and_roots(self):
        # Symbolic residual domain traps MUST fail on 'real'
        for bad_sym in [
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "(x - 1)/(x - 1)", "rhs": "1"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "(x**2 - 1)/(x - 1)", "rhs": "x + 1"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "exp(ln(x))", "rhs": "x"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "sqrt(x - 5)**2", "rhs": "x - 5"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "sqrt(-x**2 - 1) - sqrt(-x**2 - 1)", "rhs": "0"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "tan(x) - tan(x)", "rhs": "0"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "sin(asin(x))", "rhs": "x"},
        ]:
            res = execute_sandbox_request(bad_sym)
            self.assertEqual(res["status"], "failed", f"Expected failed for {bad_sym}, got {res}")

        # Globally valid identities with declared domain MUST still pass
        for good_sym in [
            {"kind": "symbolic_residual", "variables": {"x": "positive"}, "lhs": "exp(ln(x))", "rhs": "x"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "ln(exp(x))", "rhs": "x"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "1/(x**2 + 1)", "rhs": "1/(1 + x**2)"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "sqrt(x**2 + 1) * sqrt(x**2 + 1)", "rhs": "x**2 + 1"},
        ]:
            res = execute_sandbox_request(good_sym)
            self.assertEqual(res["status"], "passed", f"Expected passed for {good_sym}, got {res}")

        # Numerical tolerance domain traps MUST fail
        for bad_num in [
            {"kind": "numerical_tolerance_check", "bindings": {"x": 1}, "lhs": "(x - 1)/(x - 1)", "rhs": "1"},
            {"kind": "numerical_tolerance_check", "bindings": {"x": 0}, "lhs": "sqrt(x - 5)**2", "rhs": "x - 5"},
            {"kind": "numerical_tolerance_check", "bindings": {"x": -2}, "lhs": "exp(ln(x))", "rhs": "x"},
        ]:
            res = execute_sandbox_request(bad_num)
            self.assertEqual(res["status"], "failed", f"Expected failed for {bad_num}, got {res}")

        # domain_roots_check fractional/irrational Pow, tan pole, asin/acos bounds, complex/infinite roots MUST fail
        for bad_roots in [
            {"kind": "domain_roots_check", "variable": "x", "lhs": "(x - 5)**Rational(1, 2) * (x - 5)**Rational(1, 2)", "rhs": "x - 5", "candidateRoots": ["0"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "(x - 1)**(-pi) * (x - 1)**pi", "rhs": "1", "candidateRoots": ["1"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "tan(x) - tan(x)", "rhs": "0", "candidateRoots": ["pi/2"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "sin(asin(x))", "rhs": "x", "candidateRoots": ["2"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "cos(acos(x))", "rhs": "x", "candidateRoots": ["5"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "x**2 + 1", "rhs": "0", "candidateRoots": ["I"]},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "atan(x)", "rhs": "pi/2", "candidateRoots": ["oo"]},
        ]:
            res = execute_sandbox_request(bad_roots)
            self.assertEqual(res["status"], "failed", f"Expected failed for {bad_roots}, got {res}")

    def test_contract_binding_preserved_on_input_error_and_alters_digest(self):
        bad = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "x + 1",
            "rhs": "1 + x",
            "problemDigest": "not-a-sha256",
        })
        self.assertEqual(bad["status"], "failed")
        self.assertEqual(bad["checkKind"], "invalid_contract_binding")

        # Valid contractBinding must still be echoed on downstream SandboxInputError!
        d_err = sha256(b"syntax-error-prob").hexdigest()
        rev_err = sha256(b"syntax-error-rev").hexdigest()
        syntax_err = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "__import__('os')",
            "rhs": "0",
            "problemDigest": d_err,
            "answerRevisionDigest": rev_err,
        })
        self.assertEqual(syntax_err["status"], "failed")
        self.assertEqual(syntax_err.get("contractBinding", {}).get("problemDigest"), d_err)
        self.assertEqual(syntax_err.get("contractBinding", {}).get("answerRevisionDigest"), rev_err)

        d1 = sha256(b"problem-A").hexdigest()
        d2 = sha256(b"problem-B").hexdigest()
        rev = sha256(b"rev-1").hexdigest()
        r1 = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "x + 1",
            "rhs": "1 + x",
            "problemDigest": d1,
            "answerRevisionDigest": rev,
        })
        r2 = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "x + 1",
            "rhs": "1 + x",
            "problemDigest": d2,
            "answerRevisionDigest": rev,
        })
        self.assertEqual(r1["status"], "passed")
        self.assertEqual(r2["status"], "passed")
        self.assertNotEqual(r1["receiptDigest"], r2["receiptDigest"])

    def test_launcher_refuses_secret_env_leak(self):
        launcher = os.path.join(SCRIPT_DIR, "sci_sandbox_launcher.py")
        env = dict(os.environ)
        env["OPENROUTER_API_KEY"] = "sk-or-must-never-leak"
        proc = subprocess.run(
            [sys.executable, "-E", "-s", "-B", launcher],
            input=b'{"kind":"unit_dimensional_check","lhsUnit":"N","rhsUnit":"kg*m/s**2"}',
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 126)
        self.assertIn(b"sci_sandbox_secret_env_forbidden", proc.stderr)

    def test_run_isolated_scientific_check_strips_secrets_and_executes_cleanly(self):
        payload = json.dumps({
            "kind": "domain_roots_check",
            "variable": "x",
            "lhs": "(x**2 - 1)/(x - 1)",
            "rhs": "2",
            "candidateRoots": ["1"],
            "problemDigest": sha256(b"p-pole").hexdigest(),
            "answerRevisionDigest": sha256(b"rev-pole").hexdigest(),
        }).encode("utf-8")
        dirty_env = dict(os.environ)
        dirty_env["SUPABASE_SERVICE_ROLE_KEY"] = "sb_secret_never_passed"
        dirty_env["GETSTUDY_SCI_SANDBOX_TOKEN"] = TEST_TOKEN
        receipt = run_isolated_scientific_check(
            payload,
            "domain_roots_check",
            timeout_seconds=8.0,
            script_dir=SCRIPT_DIR,
            child_env=dirty_env,
        )
        self.assertEqual(receipt["status"], "failed")
        self.assertEqual(len(receipt["receiptDigest"]), 64)
        self.assertEqual(receipt["contractBinding"]["problemDigest"], sha256(b"p-pole").hexdigest())

    def test_http_server_asgi_auth_oidc_validation_and_verify(self):
        now = int(time.time())
        oidc_cfg = VercelOidcConfig(
            issuer="https://oidc.vercel.com/nas-9c1f",
            audience="https://vercel.com/nas-9c1f",
            owner_id="team_test_owner",
            allowed_project_ids=frozenset({"prj_web_prod"}),
            allowed_environments=frozenset({"production"}),
        )
        verifier = VercelOidcVerifier(oidc_cfg, jwks_fetcher=lambda _url: _TEST_JWKS)
        app = create_app(
            bearer_token=TEST_TOKEN,
            oidc_verifier=verifier,
            max_concurrent=2,
            check_timeout_seconds=8.0,
            script_dir=SCRIPT_DIR,
        )

        # Minimal /healthz (no version/config leak)
        st, hdrs, raw = _asgi_call(app, "GET", "/healthz")
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(raw), {"ok": True})
        self.assertEqual(hdrs.get("cache-control"), "no-store")

        valid_body = json.dumps({
            "kind": "unit_dimensional_check",
            "lhsUnit": "Ohm*F",
            "rhsUnit": "s",
            "problemDigest": sha256(b"rc-tau").hexdigest(),
        }).encode("utf-8")

        # 1. Missing bearer -> 401
        st, _, _ = _asgi_call(app, "POST", "/verify", headers={"content-type": "application/json"}, body=valid_body)
        self.assertEqual(st, 401)

        # 2. Valid bearer but missing OIDC header -> 401 (uniform detail)
        st, _, raw = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={"authorization": f"Bearer {TEST_TOKEN}", "content-type": "application/json"},
            body=valid_body,
        )
        self.assertEqual(st, 401)
        self.assertEqual(json.loads(raw)["detail"], "unauthorized")

        # 3. Ambient x-vercel-oidc-token ignored -> 401
        prod_jwt = _sign_rs256_jwt({
            "iss": oidc_cfg.issuer,
            "aud": oidc_cfg.audience,
            "sub": "owner:nas-9c1f:project:getstudy-app:environment:production",
            "owner_id": "team_test_owner",
            "project_id": "prj_web_prod",
            "environment": "production",
            "iat": now - 10,
            "exp": now + 300,
        })
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={
                "authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-oidc-token": prod_jwt,
                "content-type": "application/json",
            },
            body=valid_body,
        )
        self.assertEqual(st, 401)

        # 4. Preview-to-Production JWT rejected -> 401
        preview_jwt = _sign_rs256_jwt({
            "iss": oidc_cfg.issuer,
            "aud": oidc_cfg.audience,
            "sub": "owner:nas-9c1f:project:getstudy-app:environment:preview",
            "owner_id": "team_test_owner",
            "project_id": "prj_web_prod",
            "environment": "preview",
            "iat": now - 10,
            "exp": now + 300,
        })
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={
                "authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-trusted-oidc-idp-token": preview_jwt,
                "content-type": "application/json",
            },
            body=valid_body,
        )
        self.assertEqual(st, 401)

        auth_headers = {
            "authorization": f"Bearer {TEST_TOKEN}",
            "x-vercel-trusted-oidc-idp-token": prod_jwt,
            "content-type": "application/json",
        }

        # 4b. x-getstudy-caller-oidc-token alone succeeds (Vercel Edge strips x-vercel-trusted-oidc-idp-token)
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={
                "authorization": f"Bearer {TEST_TOKEN}",
                "x-getstudy-caller-oidc-token": prod_jwt,
                "content-type": "application/json",
            },
            body=valid_body,
        )
        self.assertEqual(st, 200)

        # 4c. Mismatched dual OIDC headers rejected -> 401
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={
                "authorization": f"Bearer {TEST_TOKEN}",
                "x-vercel-trusted-oidc-idp-token": preview_jwt,
                "x-getstudy-caller-oidc-token": prod_jwt,
                "content-type": "application/json",
            },
            body=valid_body,
        )
        self.assertEqual(st, 401)

        # 5. Wrong content-type -> 415
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers={**auth_headers, "content-type": "text/plain"},
            body=b"hello",
        )
        self.assertEqual(st, 415)

        # 6. Oversized body (> 64 KiB) -> 413
        st, _, _ = _asgi_call(
            app,
            "POST",
            "/verify",
            headers=auth_headers,
            body=b'{"kind":"unit_dimensional_check","pad":"' + (b"x" * 70_000) + b'"}',
        )
        self.assertEqual(st, 413)

        # 7. Unsupported kind -> 400
        st, _, _ = _asgi_call(app, "POST", "/verify", headers=auth_headers, body=b'{"kind":"exec_shell"}')
        self.assertEqual(st, 400)

        # 8. Valid dual-factor Bearer + Production RS256 OIDC -> 200
        st, _, raw = _asgi_call(app, "POST", "/verify", headers=auth_headers, body=valid_body)
        self.assertEqual(st, 200)
        parsed = json.loads(raw)
        self.assertEqual(parsed["status"], "passed")
        self.assertEqual(parsed["contractBinding"]["problemDigest"], sha256(b"rc-tau").hexdigest())
        self.assertEqual(len(parsed["receiptDigest"]), 64)

    def test_http_server_concurrency_429_and_timeout_504(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            # Mock slow launcher to test 429 saturation and 504 server-side timeout deterministically
            slow_launcher = os.path.join(tmpdir, "sci_sandbox_launcher.py")
            with open(slow_launcher, "w", encoding="utf-8") as fh:
                fh.write("import sys, time\nsys.stdin.read()\ntime.sleep(2.5)\n")

            app = create_app(
                bearer_token=TEST_TOKEN,
                max_concurrent=1,
                check_timeout_seconds=0.6,
                script_dir=tmpdir,
            )
            headers = {"authorization": f"Bearer {TEST_TOKEN}", "content-type": "application/json"}
            body = b'{"kind":"unit_dimensional_check","lhsUnit":"N","rhsUnit":"kg*m/s**2"}'

            async def _run_concurrent():
                t1 = asyncio.create_task(_asgi_call_async(app, "POST", "/verify", headers=headers, body=body))
                await asyncio.sleep(0.1)
                t2 = asyncio.create_task(_asgi_call_async(app, "POST", "/verify", headers=headers, body=body))
                return await asyncio.gather(t1, t2)

            (st1, _, raw1), (st2, hdrs2, _) = asyncio.run(_run_concurrent())
            self.assertEqual(st1, 504)
            self.assertEqual(json.loads(raw1)["status"], "timeout")
            self.assertEqual(st2, 429)
            self.assertEqual(hdrs2.get("retry-after"), "1")

    def test_services_sci_sandbox_directory_in_sync_with_scripts(self):
        synced_files = (
            "scientific_sandbox.py",
            "sci_sandbox_launcher.py",
            "sci_sandbox_server.py",
            "vercel_oidc_auth.py",
            "scientific-sandbox-requirements.txt",
        )
        for name in synced_files:
            src_path = os.path.join(SCRIPT_DIR, name)
            dst_path = os.path.join(SERVICE_DIR, name)
            self.assertTrue(os.path.isfile(dst_path), f"Missing synced file: {dst_path}")
            with open(src_path, "rb") as f1, open(dst_path, "rb") as f2:
                self.assertEqual(f1.read(), f2.read(), f"services/sci-sandbox/{name} is out of sync with scripts/{name}")


if __name__ == "__main__":
    unittest.main()
