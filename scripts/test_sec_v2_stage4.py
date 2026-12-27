import sys
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


class Stage4SecuritySandboxTests(unittest.TestCase):
    def test_scientific_sandbox_blocks_power_towers_and_symbolic_substitution_bombs(self):
        try:
            import sympy  # noqa: F401
        except ImportError:
            self.skipTest("SymPy not installed in host Python (verified inside Docker image)")

        from scientific_sandbox import execute_sandbox_request

        # 1. Unary-plus-wrapped rational & negative-exponent power towers (#4)
        for expr in [
            "(+((+((+(((1/3)**200))**200))**200)))**200",
            "(+((+((10**18)**(-200)))**(-200)))**(-200)",
            "((1/3)**2000)",
            "(10**18)**(-200)",
        ]:
            t0 = time.monotonic()
            res = execute_sandbox_request({"kind": "symbolic_residual", "lhs": expr, "rhs": "0"})
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            self.assertEqual(res["status"], "failed", f"must reject {expr}: {res}")
            self.assertLess(elapsed_ms, 200.0, f"rejection of {expr} took {elapsed_ms:.1f}ms")

        # 2. Symbolic exponent 2**x with candidateRoots = ["1000000000000000000"] (#4)
        t0 = time.monotonic()
        res_sub = execute_sandbox_request({
            "kind": "domain_roots_check",
            "variable": "x",
            "lhs": "2**x",
            "rhs": "1",
            "candidateRoots": ["1000000000000000000"],
        })
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        self.assertEqual(res_sub["status"], "failed", f"must reject 2**(10**18) substitution: {res_sub}")
        self.assertLess(elapsed_ms, 200.0, f"substitution rejection took {elapsed_ms:.1f}ms")

        # 3. Legitimate symbolic math still passes
        ok = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "(x + 1)**2",
            "rhs": "x**2 + 2*x + 1",
        })
        self.assertEqual(ok["status"], "passed")

    def test_extract_document_propagates_child_tesseract_oom_as_oom_error(self):
        try:
            import extract_document
        except ImportError:
            self.skipTest("extract_document dependencies not installed on host")

        fake_img = MagicMock()
        fake_proc = MagicMock(returncode=-9, stdout=b"", stderr=b"")
        with patch.object(extract_document.subprocess, "run", return_value=fake_proc):
            with self.assertRaises(extract_document.OomKilledError):
                extract_document.recognize_text(fake_img)

    def test_parser_sandbox_maps_docker_oomkilled_true_on_exit_1_to_pdf_content_error(self):
        from parser_sandbox import DockerDocumentSandbox, PdfContentError

        sandbox = DockerDocumentSandbox("getstudy-parser:test", timeout=5)
        fake_child = MagicMock()
        fake_child.__enter__.return_value = fake_child
        fake_child.__exit__.return_value = False
        fake_child.stdout.read.return_value = b""
        fake_child.wait.return_value = 1

        def fake_run(cmd, **kwargs):
            if "inspect" in cmd:
                return MagicMock(returncode=0, stdout="true\n")
            return MagicMock(returncode=0, stdout="")

        with patch("parser_sandbox.subprocess.Popen", return_value=fake_child), \
             patch("parser_sandbox.subprocess.run", side_effect=fake_run):
            with self.assertRaisesRegex(PdfContentError, "memory limit"):
                sandbox.run(["docker", "run"], "getstudy-parser-oom", MagicMock(), {})

    def test_host_supervisor_refuses_in_process_pillow_image_decoding(self):
        from index_pdf import normalize_image_orientation_upright

        with self.assertRaisesRegex(RuntimeError, "host_in_process_image_decode_forbidden"):
            normalize_image_orientation_upright(b"\xff\xd8\xff\xe0fake-jpeg")

    def test_pdf_stream_precheck_is_linear_and_fails_closed_on_bypass_patterns(self):
        try:
            import extract_document
        except ImportError:
            self.skipTest("extract_document dependencies not installed on host")

        # 1. F-2bbe031999: 100k unterminated `stream\n` tokens must finish in <100ms (O(N), zero ReDoS)
        payload = b"stream\n" * 100_000
        t0 = time.monotonic()
        extract_document.check_pdf_decompression_bounds(payload)
        self.assertLess((time.monotonic() - t0) * 1000.0, 200.0)

        # 2. F-4074c43751: `(endobj)` inside literal string cannot hide /FlateDecode and corrupt zlib fails closed
        crafted = b"1 0 obj\n<< /Filter /FlateDecode /Title (endobj) >>\nstream\nnot-valid-zlib\nendstream\nendobj\n"
        with self.assertRaises(ValueError):
            extract_document.check_pdf_decompression_bounds(crafted)

        # 3. F-4074c43751: chained non-Flate + Flate filter fails closed
        chained = b"1 0 obj\n<< /Filter [/ASCIIHexDecode /FlateDecode] >>\nstream\n789c\nendstream\nendobj\n"
        with self.assertRaises(ValueError):
            extract_document.check_pdf_decompression_bounds(chained)

        # 4. F-35d6047619: has_dominant_image enforces max_depth=1 and MAX_LAYOUT_OBJECTS cap
        fake_page = MagicMock()
        fake_page.get_bbox.return_value = (0, 0, 100, 100)
        fake_page.get_objects.return_value = iter([])
        self.assertFalse(extract_document.has_dominant_image(fake_page))
        fake_page.get_objects.assert_called_once()
        _, kwargs = fake_page.get_objects.call_args
        self.assertEqual(kwargs.get("max_depth"), 1)

    def test_scientific_sandbox_run2_power_and_ode_bypasses_blocked(self):
        try:
            import sympy  # noqa: F401
        except ImportError:
            self.skipTest("SymPy not installed in host Python")

        from scientific_sandbox import execute_sandbox_request

        # F-b2fbf19a58 bypasses: ode_ic_check raw subs, nested Pow under div/sqrt, composite Mul base, exp(k*log(2)), trig-collapsed exponent
        cases = [
            {"kind": "ode_ic_check", "independentVar": "t", "solution": "1000000000000000000", "odeResidual": "2**y"},
            {"kind": "domain_roots_check", "variable": "x", "lhs": "1/(1 + 2**x)", "rhs": "0", "candidateRoots": ["1000000000000000000"]},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "(999999999999999999*x)**200", "rhs": "0"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "exp(1000000000000000000*log(2))", "rhs": "0"},
            {"kind": "symbolic_residual", "variables": {"x": "real"}, "lhs": "2**(1000000000000000000*(sin(x)*sin(x)+cos(x)*cos(x)))", "rhs": "0"},
        ]
        for req in cases:
            t0 = time.monotonic()
            res = execute_sandbox_request(req)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            self.assertEqual(res["status"], "failed", f"must reject bypass {req}: {res}")
            self.assertLess(elapsed_ms, 250.0, f"bypass rejection took {elapsed_ms:.1f}ms")

    def test_parser_sandbox_maps_timeout_124_to_non_retryable_pdf_content_error(self):
        from parser_sandbox import DockerDocumentSandbox, PdfContentError

        sandbox = DockerDocumentSandbox("getstudy-parser:test", timeout=5)
        fake_child = MagicMock()
        fake_child.__enter__.return_value = fake_child
        fake_child.__exit__.return_value = False
        fake_child.stdout.read.return_value = b""
        fake_child.wait.return_value = 124
        with patch("parser_sandbox.subprocess.Popen", return_value=fake_child), \
             patch("parser_sandbox.subprocess.run", return_value=MagicMock(returncode=0, stdout="false\n")):
            with self.assertRaisesRegex(PdfContentError, "time limit"):
                sandbox.run(["docker", "run"], "getstudy-parser-timeout", MagicMock(), {})


if __name__ == "__main__":
    unittest.main()
