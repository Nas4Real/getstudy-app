import json
import os
import subprocess
import sys
import unittest

from scientific_sandbox import MAX_REQUEST_BYTES, execute_sandbox_request


class ScientificSandboxTests(unittest.TestCase):
    def test_symbolic_residual_passes_identities_and_catches_real_domain_sign_trap(self):
        ok = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "sin(x)**2 + cos(x)**2",
            "rhs": "1",
        })
        self.assertEqual(ok["status"], "passed")
        self.assertEqual(len(ok["receiptDigest"]), 64)

        # Classic V8.3 C08 counterexample: sqrt(x**2) != x for real x (fails at x < 0!)
        trap_real = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "real"},
            "lhs": "sqrt(x**2)",
            "rhs": "x",
        })
        self.assertEqual(trap_real["status"], "failed")

        # Same expression IS valid when x is explicitly declared positive
        ok_pos = execute_sandbox_request({
            "kind": "symbolic_residual",
            "variables": {"x": "positive"},
            "lhs": "sqrt(x**2)",
            "rhs": "x",
        })
        self.assertEqual(ok_pos["status"], "passed")

    def test_ode_ic_check_verifies_residual_and_catches_wrong_initial_condition(self):
        # y'' + y = 0, y(t) = 2*cos(t) + 3*sin(t), y(0)=2, y'(0)=3
        ok = execute_sandbox_request({
            "kind": "ode_ic_check",
            "independentVar": "t",
            "solution": "2*cos(t) + 3*sin(t)",
            "odeResidual": "d2y + y",
            "initialConditions": [
                {"at": "0", "value": "2", "order": 0},
                {"at": "0", "value": "3", "order": 1},
            ],
        })
        self.assertEqual(ok["status"], "passed")

        bad_ic = execute_sandbox_request({
            "kind": "ode_ic_check",
            "independentVar": "t",
            "solution": "2*cos(t) + 3*sin(t)",
            "odeResidual": "d2y + y",
            "initialConditions": [
                {"at": "0", "value": "5", "order": 0},
            ],
        })
        self.assertEqual(bad_ic["status"], "failed")

    def test_domain_roots_check_catches_extraneous_squared_root(self):
        # sqrt(x + 2) = -x -> squaring gives x = 2 (EXTRANEOUS!) and x = -1 (VALID!)
        valid = execute_sandbox_request({
            "kind": "domain_roots_check",
            "variable": "x",
            "lhs": "sqrt(x + 2)",
            "rhs": "-x",
            "candidateRoots": ["-1"],
            "domainConstraints": [{"expr": "x + 2", "op": ">=", "bound": "0"}],
        })
        self.assertEqual(valid["status"], "passed")

        extraneous = execute_sandbox_request({
            "kind": "domain_roots_check",
            "variable": "x",
            "lhs": "sqrt(x + 2)",
            "rhs": "-x",
            "candidateRoots": ["-1", "2"],
            "domainConstraints": [{"expr": "x + 2", "op": ">=", "bound": "0"}],
        })
        self.assertEqual(extraneous["status"], "failed")

        # S6-R1-N1: candidateRoots must be closed constants (symbol 'x' cannot be submitted as a root)
        symbolic_root = execute_sandbox_request({
            "kind": "domain_roots_check",
            "variable": "x",
            "lhs": "x",
            "rhs": "x",
            "candidateRoots": ["x"],
        })
        self.assertEqual(symbolic_root["status"], "failed")

    def test_unit_dimensional_check_and_numerical_tolerance_check(self):
        # F = m*a -> kg*m/s**2 == N; kinetic energy kg*m**2/s**2 == J; electric power V*A == W
        self.assertEqual(
            execute_sandbox_request({"kind": "unit_dimensional_check", "lhsUnit": "kg*m/s**2", "rhsUnit": "N"})["status"],
            "passed",
        )
        self.assertEqual(
            execute_sandbox_request({
                "kind": "unit_dimensional_check",
                "lhsUnit": "kJ",
                "lhsValue": 1.5,
                "rhsUnit": "J",
                "rhsValue": 1500,
            })["status"],
            "passed",
        )
        # Wrong dimension J vs N MUST fail
        self.assertEqual(
            execute_sandbox_request({"kind": "unit_dimensional_check", "lhsUnit": "J", "rhsUnit": "N"})["status"],
            "failed",
        )

        # S6-R1-F4: non-finite / string / out-of-range rtol MUST fail closed (never force false passed!)
        for bad_rtol in ["inf", float("inf"), float("nan"), -0.1, 2.0, True]:
            res_rtol = execute_sandbox_request({
                "kind": "unit_dimensional_check",
                "lhsUnit": "kJ",
                "lhsValue": 1,
                "rhsUnit": "J",
                "rhsValue": 999999999,
                "rtol": bad_rtol,
            })
            self.assertEqual(res_rtol["status"], "failed", f"Expected failure for bad rtol={bad_rtol!r}")

        # Numerical tolerance check
        self.assertEqual(
            execute_sandbox_request({
                "kind": "numerical_tolerance_check",
                "lhs": "exp(x)",
                "rhs": "1 + x + x**2/2 + x**3/6",
                "bindings": {"x": 0.01},
                "atol": 1e-8,
                "rtol": 1e-7,
            })["status"],
            "passed",
        )
        self.assertEqual(
            execute_sandbox_request({
                "kind": "numerical_tolerance_check",
                "lhs": "exp(x)",
                "rhs": "1 + x",
                "bindings": {"x": 1.0},
                "atol": 1e-4,
                "rtol": 1e-4,
            })["status"],
            "failed",
        )

    def test_adversarial_injection_and_resource_bombs_are_blocked_by_ast_whitelist(self):
        attacks = [
            "__import__('os').system('id')",
            "open('/etc/passwd').read()",
            "().__class__.__mro__[1].__subclasses__()",
            "(lambda z: z)(1)",
            "[x for x in range(1000)]",
            "2**(2**30)",
            "((2**200)**200)**200",
            "(10**100)**100",
            "2**99999999",
            "(" * 40 + "1" + ")" * 40,
            "1" + "+1" * 300,
        ]
        for payload in attacks:
            res = execute_sandbox_request({
                "kind": "symbolic_residual",
                "variables": {"x": "real"},
                "lhs": payload,
                "rhs": "0",
            })
            self.assertEqual(res["status"], "failed", f"Attack must fail closed: {payload[:40]}")

    def test_cli_stdin_enforces_size_limit_and_valid_json(self):
        script_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "scientific_sandbox.py")
        proc = subprocess.run(
            [sys.executable, "-E", "-s", "-B", script_path],
            input=b" " * (MAX_REQUEST_BYTES + 10),
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0)
        parsed = json.loads(proc.stdout.decode("utf-8"))
        self.assertEqual(parsed["status"], "failed")
        self.assertEqual(parsed["checkKind"], "request_too_large")

        # S6-R1-F4: JSON NaN / Infinity rejected at stdin JSON parser
        proc_inf = subprocess.run(
            [sys.executable, "-E", "-s", "-B", script_path],
            input=b'{"kind":"unit_dimensional_check","lhsUnit":"kJ","lhsValue":1,"rhsUnit":"J","rhsValue":999,"rtol":Infinity}',
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(proc_inf.returncode, 0)
        parsed_inf = json.loads(proc_inf.stdout.decode("utf-8"))
        self.assertEqual(parsed_inf["status"], "failed")
        self.assertEqual(parsed_inf["checkKind"], "invalid_json")


if __name__ == "__main__":
    unittest.main()
