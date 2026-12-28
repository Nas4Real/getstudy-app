"""
GetStudy AI V8.3 — Isolated Non-Root, Networkless Scientific AST Sandbox
(Sprint 6 T6.2 — F27, F28, F53, §08.1, §09.1).

Security contract:
  - Runs as unprivileged non-root user (`65534:65534`), `--network none`, read-only rootfs,
    zero DB/API credentials or secrets, bounded CPU/RAM/wall-clock/output limits.
  - ZERO `eval`, ZERO `exec`, ZERO `sympify(raw_string)`, ZERO `compile`, ZERO shell,
    ZERO arbitrary imports, ZERO attribute access (`ast.Attribute`), ZERO dunder identifiers.
  - Every mathematical expression is compiled strictly through `SafeMathAstCompiler`
    (explicit Python `ast` whitelist with node count <= 256, depth <= 24, integer exponent <= 200).
  - Accepts ONLY typed JSON requests on stdin (<= 64 KB) for 5 structured verification kinds:
      1. `symbolic_residual`
      2. `ode_ic_check`
      3. `domain_roots_check`
      4. `unit_dimensional_check`
      5. `numerical_tolerance_check`
  - Returns typed `CheckReceipt` JSON (`passed | failed | inconclusive | timeout | unsupported`).
"""

from __future__ import annotations

import ast
from hashlib import sha256
import importlib.metadata as importlib_metadata
import json
import math
import re
import sys
import time
from typing import Any

import sympy as sp


def _pkg_version(name: str) -> str | None:
    try:
        return importlib_metadata.version(name)
    except importlib_metadata.PackageNotFoundError:
        return None


NUMPY_VERSION: str | None = _pkg_version("numpy")
SCIPY_VERSION: str | None = _pkg_version("scipy")
PINT_VERSION: str | None = _pkg_version("pint")


MAX_REQUEST_BYTES = 65_536
MAX_EXPR_CHARS = 1_500
MAX_AST_NODES = 256
MAX_AST_DEPTH = 24
MAX_INT_LITERAL = 10**18
MAX_EXPONENT_ABS = 200
MAX_VARIABLES = 12
MAX_CANDIDATE_ROOTS = 16
MAX_CONSTRAINTS = 12
VALID_VAR_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,15}$")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_PROBLEM_REF_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")

ALLOWED_KINDS = frozenset({
    "symbolic_residual",
    "ode_ic_check",
    "domain_roots_check",
    "unit_dimensional_check",
    "numerical_tolerance_check",
})

ALLOWED_CONSTANTS: dict[str, Any] = {
    "pi": sp.pi,
    "E": sp.E,
    "e": sp.E,
    "I": sp.I,
    "oo": sp.oo,
}

ALLOWED_FUNCTIONS: dict[str, tuple[Any, int, int]] = {
    # name: (callable, min_args, max_args)
    "sin": (sp.sin, 1, 1),
    "cos": (sp.cos, 1, 1),
    "tan": (sp.tan, 1, 1),
    "asin": (sp.asin, 1, 1),
    "acos": (sp.acos, 1, 1),
    "atan": (sp.atan, 1, 1),
    "sinh": (sp.sinh, 1, 1),
    "cosh": (sp.cosh, 1, 1),
    "tanh": (sp.tanh, 1, 1),
    "exp": (sp.exp, 1, 1),
    "log": (sp.log, 1, 2),
    "ln": (sp.log, 1, 1),
    "sqrt": (sp.sqrt, 1, 1),
    "Abs": (sp.Abs, 1, 1),
    "abs": (sp.Abs, 1, 1),
    "floor": (sp.floor, 1, 1),
    "ceiling": (sp.ceiling, 1, 1),
    "Rational": (sp.Rational, 2, 2),
}


class SandboxInputError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _is_safe_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def build_symbol_map(raw_vars: Any) -> dict[str, sp.Symbol]:
    """Creates SymPy symbols strictly from declared variable specs with explicit domain assumptions."""
    if raw_vars is None:
        return {}
    if not isinstance(raw_vars, dict) or len(raw_vars) > MAX_VARIABLES:
        raise SandboxInputError("invalid_variables", "variables must be an object with at most 12 entries")
    symbols: dict[str, sp.Symbol] = {}
    for name, domain in raw_vars.items():
        if not isinstance(name, str) or not VALID_VAR_NAME_RE.match(name) or name.startswith("__"):
            raise SandboxInputError("invalid_variable_name", f"Invalid variable name: {name!r}")
        if name in ALLOWED_CONSTANTS or name in ALLOWED_FUNCTIONS:
            raise SandboxInputError("reserved_variable_name", f"Variable name collides with reserved symbol: {name}")
        if domain == "real":
            symbols[name] = sp.Symbol(name, real=True)
        elif domain == "positive":
            symbols[name] = sp.Symbol(name, real=True, positive=True)
        elif domain == "nonnegative":
            symbols[name] = sp.Symbol(name, real=True, nonnegative=True)
        elif domain == "integer":
            symbols[name] = sp.Symbol(name, integer=True)
        elif domain == "complex":
            symbols[name] = sp.Symbol(name, complex=True)
        else:
            raise SandboxInputError(
                "invalid_variable_domain",
                f"Variable {name} domain must be real|positive|nonnegative|integer|complex",
            )
    return symbols


MAX_RATIONAL_BITS = 2048


def _enforce_rational_bit_bound(expr: sp.Expr) -> None:
    """Recursively rejects exact Integer or Rational atoms whose numerator or denominator exceeds 2048 bits (#4, F-b2fbf19a58)."""
    if isinstance(expr, sp.Rational):
        p_bits = abs(int(expr.p)).bit_length()
        q_bits = abs(int(expr.q)).bit_length()
        if p_bits > MAX_RATIONAL_BITS or q_bits > MAX_RATIONAL_BITS:
            raise SandboxInputError("power_magnitude_exceeded", "Exact rational value exceeds 2048-bit safety bound")
        return
    if hasattr(expr, "atoms"):
        for rat in expr.atoms(sp.Rational):
            p_bits = abs(int(rat.p)).bit_length()
            q_bits = abs(int(rat.q)).bit_length()
            if p_bits > MAX_RATIONAL_BITS or q_bits > MAX_RATIONAL_BITS:
                raise SandboxInputError("power_magnitude_exceeded", "Exact rational value exceeds 2048-bit safety bound")


def _enforce_power_magnitude_bound(base: sp.Expr, abs_exp: float) -> None:
    """Enforces 2048-bit growth cap across BOTH direct and composite (Mul/Add) Rational bases regardless of exponent sign (#4, F-b2fbf19a58)."""
    rats = [base] if isinstance(base, sp.Rational) else list(base.atoms(sp.Rational)) if hasattr(base, "atoms") else []
    for rat in rats:
        num = abs(int(rat.p))
        den = abs(int(rat.q))
        max_bits = max(num.bit_length() if num > 1 else 0, den.bit_length() if den > 1 else 0)
        if max_bits > 0 and max_bits * abs_exp > MAX_RATIONAL_BITS:
            raise SandboxInputError("power_magnitude_exceeded", "Rational/integer power exceeds 2048-bit safety bound")


def _enforce_symbolic_exponent_bound(exp_expr: sp.Expr) -> None:
    """Rejects large numeric coefficients inside symbolic exponents before simplify() can collapse them (F-b2fbf19a58)."""
    for num in exp_expr.atoms(sp.Number):
        try:
            v = float(num.evalf())
        except (TypeError, ValueError):
            raise SandboxInputError("invalid_exponent", "Non-evaluable exponent coefficient") from None
        if not math.isfinite(v) or abs(v) > MAX_EXPONENT_ABS:
            raise SandboxInputError("exponent_bound_exceeded", f"Exponent coefficient exceeds |{MAX_EXPONENT_ABS}| bound")


def _safe_subs(expr: sp.Expr, subs_map: dict[sp.Symbol, sp.Expr]) -> sp.Expr:
    """Bottom-up safe substitution validating inner Pow and exp(k*log(a)) nodes before outer evaluation (#4, F-b2fbf19a58)."""
    def _eval_node(node: sp.Expr) -> sp.Expr:
        if node.is_Atom:
            return subs_map.get(node, node)
        new_args = tuple(_eval_node(arg) for arg in node.args)
        if isinstance(node, sp.Pow):
            base_sub, exp_sub = new_args
            if exp_sub.is_Number:
                try:
                    exp_float = float(exp_sub.evalf())
                except (TypeError, ValueError):
                    raise SandboxInputError("invalid_exponent", "Non-evaluable substituted exponent") from None
                if not math.isfinite(exp_float) or abs(exp_float) > MAX_EXPONENT_ABS:
                    raise SandboxInputError("exponent_bound_exceeded", f"Substituted exponent exceeds |{MAX_EXPONENT_ABS}| bound")
                _enforce_power_magnitude_bound(base_sub, abs(exp_float))
            else:
                _enforce_symbolic_exponent_bound(exp_sub)
            res = base_sub ** exp_sub
            _enforce_rational_bit_bound(res)
            return res
        if isinstance(node, sp.exp):
            arg_sub = new_args[0]
            if arg_sub.has(sp.log):
                _enforce_symbolic_exponent_bound(arg_sub)
            elif arg_sub.is_Number:
                try:
                    v = float(arg_sub.evalf())
                except (TypeError, ValueError):
                    raise SandboxInputError("invalid_exponent", "Non-evaluable exp() argument") from None
                if not math.isfinite(v) or abs(v) > MAX_EXPONENT_ABS:
                    raise SandboxInputError("exponent_bound_exceeded", f"exp() argument exceeds |{MAX_EXPONENT_ABS}| bound")
            res = sp.exp(arg_sub)
            _enforce_rational_bit_bound(res)
            return res
        res = node.func(*new_args)
        _enforce_rational_bit_bound(res)
        return res

    res = _eval_node(expr)
    _enforce_rational_bit_bound(res)
    return res


class SafeMathAstCompiler:
    """
    Zero-eval, zero-sympify restricted Python AST expression compiler.
    Translates ONLY safe arithmetic/symbolic AST trees into SymPy Expr objects.
    """

    def __init__(self, symbols: dict[str, sp.Symbol]):
        self._symbols = symbols
        self._node_count = 0
        self._implicit_domain_checks: list[tuple[sp.Expr, str, sp.Expr, str]] = []

    def compile_expr(self, expr_str: str) -> sp.Expr:
        expr, _ = self.compile_expr_with_domain(expr_str)
        return expr

    def compile_expr_with_domain(
        self, expr_str: str
    ) -> tuple[sp.Expr, list[tuple[sp.Expr, str, sp.Expr, str]]]:
        if not isinstance(expr_str, str) or not expr_str.strip():
            raise SandboxInputError("empty_expression", "Expression must be a non-empty string")
        if len(expr_str) > MAX_EXPR_CHARS:
            raise SandboxInputError("expression_too_long", f"Expression exceeds {MAX_EXPR_CHARS} chars")
        if "\x00" in expr_str or "__" in expr_str:
            raise SandboxInputError("forbidden_token", "Expression contains forbidden NUL or dunder token")
        try:
            tree = ast.parse(expr_str.strip(), mode="eval")
        except SyntaxError as exc:
            raise SandboxInputError("syntax_error", f"Malformed expression syntax: {exc.msg}") from None
        self._node_count = 0
        self._implicit_domain_checks = []
        expr = self._visit(tree.body, 1)
        return expr, list(self._implicit_domain_checks)

    def _visit(self, node: ast.AST, depth: int, inside_pow: bool = False) -> sp.Expr:
        self._node_count += 1
        if self._node_count > MAX_AST_NODES:
            raise SandboxInputError("ast_node_limit_exceeded", f"AST exceeds {MAX_AST_NODES} nodes")
        if depth > MAX_AST_DEPTH:
            raise SandboxInputError("ast_depth_limit_exceeded", f"AST depth exceeds {MAX_AST_DEPTH}")

        if isinstance(node, ast.Constant):
            val = node.value
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                raise SandboxInputError("forbidden_constant", "Only numeric literals are allowed")
            if isinstance(val, int):
                if abs(val) > MAX_INT_LITERAL:
                    raise SandboxInputError("literal_magnitude_exceeded", "Integer literal exceeds safe bound")
                return sp.Integer(val)
            if not math.isfinite(val) or abs(val) > float(MAX_INT_LITERAL):
                raise SandboxInputError("literal_magnitude_exceeded", "Float literal must be finite and bounded")
            return sp.Float(str(val))

        if isinstance(node, ast.Name):
            ident = node.id
            if ident.startswith("__"):
                raise SandboxInputError("forbidden_identifier", "Dunder identifiers are forbidden")
            if ident in self._symbols:
                return self._symbols[ident]
            if ident in ALLOWED_CONSTANTS:
                return ALLOWED_CONSTANTS[ident]
            raise SandboxInputError("unknown_identifier", f"Undeclared identifier: {ident}")

        if isinstance(node, ast.UnaryOp):
            operand = self._visit(node.operand, depth + 1, inside_pow=inside_pow)
            if isinstance(node.op, ast.UAdd):
                return operand
            if isinstance(node.op, ast.USub):
                return -operand
            raise SandboxInputError("forbidden_operator", f"Unsupported unary operator: {type(node.op).__name__}")

        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Pow):
                # Reject ANY nested ast.Pow anywhere in the base or exponent subtree (blocks unary-plus,
                # parenthesized, and arithmetic-wrapped power towers; #4).
                if inside_pow:
                    raise SandboxInputError("nested_power_forbidden", "Nested or chained power towers are forbidden")
                left = self._visit(node.left, depth + 1, inside_pow=True)
                right = self._visit(node.right, depth + 1, inside_pow=True)
                if not right.free_symbols and right.is_number:
                    try:
                        exp_float = float(right.evalf())
                    except (TypeError, ValueError):
                        raise SandboxInputError("invalid_exponent", "Non-evaluable numeric exponent") from None
                    if not math.isfinite(exp_float) or abs(exp_float) > MAX_EXPONENT_ABS:
                        raise SandboxInputError("exponent_bound_exceeded", f"Exponent exceeds |{MAX_EXPONENT_ABS}| bound")
                    _enforce_power_magnitude_bound(left, abs(exp_float))
                    if right.is_Integer is True:
                        if exp_float < 0:
                            self._implicit_domain_checks.append((left, "!=", sp.Integer(0), "neg_power_base_nonzero"))
                    elif isinstance(right, sp.Rational) and int(right.q) % 2 == 1:
                        if exp_float < 0:
                            self._implicit_domain_checks.append((left, "!=", sp.Integer(0), "neg_power_base_nonzero"))
                    else:
                        if exp_float < 0:
                            self._implicit_domain_checks.append((left, ">", sp.Integer(0), "neg_nonint_power_base_positive"))
                        else:
                            self._implicit_domain_checks.append((left, ">=", sp.Integer(0), "nonint_power_base_nonnegative"))
                else:
                    _enforce_symbolic_exponent_bound(right)
                result = left ** right
                _enforce_rational_bit_bound(result)
                return result

            left = self._visit(node.left, depth + 1, inside_pow=inside_pow)
            right = self._visit(node.right, depth + 1, inside_pow=inside_pow)
            if isinstance(node.op, ast.Add):
                result = left + right
                _enforce_rational_bit_bound(result)
                return result
            if isinstance(node.op, ast.Sub):
                result = left - right
                _enforce_rational_bit_bound(result)
                return result
            if isinstance(node.op, ast.Mult):
                result = left * right
                _enforce_rational_bit_bound(result)
                return result
            if isinstance(node.op, ast.Div):
                # Record denominator != 0 BEFORE SymPy can cancel (x-1)/(x-1) -> 1!
                self._implicit_domain_checks.append((right, "!=", sp.Integer(0), "denominator_nonzero"))
                result = left / right
                _enforce_rational_bit_bound(result)
                return result
            raise SandboxInputError("forbidden_operator", f"Unsupported binary operator: {type(node.op).__name__}")

        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.keywords:
                raise SandboxInputError("forbidden_call", "Only direct positional calls to whitelisted math functions are allowed")
            fn_name = node.func.id
            if fn_name not in ALLOWED_FUNCTIONS:
                raise SandboxInputError("forbidden_function", f"Function not whitelisted: {fn_name}")
            fn_callable, min_args, max_args = ALLOWED_FUNCTIONS[fn_name]
            if not (min_args <= len(node.args) <= max_args):
                raise SandboxInputError("invalid_arity", f"Function {fn_name} expects {min_args}..{max_args} args")
            compiled_args = [self._visit(arg, depth + 1, inside_pow=inside_pow) for arg in node.args]
            if fn_name == "Rational":
                if not all(a.is_Integer for a in compiled_args):
                    raise SandboxInputError("invalid_rational", "Rational() requires integer arguments")
                if compiled_args[1] == 0:
                    raise SandboxInputError("division_by_zero", "Rational denominator cannot be zero")
            if fn_name == "exp":
                arg0 = compiled_args[0]
                if arg0.has(sp.log):
                    _enforce_symbolic_exponent_bound(arg0)
                elif arg0.is_Number:
                    try:
                        v = float(arg0.evalf())
                    except (TypeError, ValueError):
                        raise SandboxInputError("invalid_exponent", "Non-evaluable exp() argument") from None
                    if not math.isfinite(v) or abs(v) > MAX_EXPONENT_ABS:
                        raise SandboxInputError("exponent_bound_exceeded", f"exp() argument exceeds |{MAX_EXPONENT_ABS}| bound")
            if fn_name in ("log", "ln"):
                self._implicit_domain_checks.append((compiled_args[0], ">", sp.Integer(0), "log_arg_positive"))
                if len(compiled_args) == 2:
                    self._implicit_domain_checks.append((compiled_args[1], ">", sp.Integer(0), "log_base_positive"))
                    self._implicit_domain_checks.append((compiled_args[1], "!=", sp.Integer(1), "log_base_ne_one"))
            if fn_name == "sqrt":
                self._implicit_domain_checks.append((compiled_args[0], ">=", sp.Integer(0), "sqrt_arg_nonnegative"))
            if fn_name == "tan":
                self._implicit_domain_checks.append((sp.cos(compiled_args[0]), "!=", sp.Integer(0), "tan_cos_nonzero"))
            if fn_name in ("asin", "acos"):
                self._implicit_domain_checks.append((compiled_args[0], ">=", sp.Integer(-1), f"{fn_name}_arg_ge_neg1"))
                self._implicit_domain_checks.append((compiled_args[0], "<=", sp.Integer(1), f"{fn_name}_arg_le_1"))
            res = fn_callable(*compiled_args)
            _enforce_rational_bit_bound(res)
            return res

        raise SandboxInputError("forbidden_ast_node", f"Disallowed AST node: {type(node).__name__}")


def _symbol_declared_domain_set(sym: sp.Symbol) -> sp.Set | None:
    if sym.is_integer:
        return sp.S.Integers
    if sym.is_positive:
        return sp.Interval.open(0, sp.oo)
    if sym.is_nonnegative:
        return sp.Interval(0, sp.oo)
    if sym.is_real:
        return sp.S.Reals
    return None


def _check_implicit_domains_globally(
    implicit_checks: list[tuple[sp.Expr, str, sp.Expr, str]],
    symbols: dict[str, sp.Symbol],
    probe_points: Any,
) -> tuple[bool, str]:
    if not implicit_checks:
        return True, ""

    for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
        if not imp_expr.free_symbols and not imp_bound.free_symbols:
            try:
                imp_val = sp.simplify(imp_expr - imp_bound)
            except (ZeroDivisionError, TypeError, ValueError):
                return False, f"implicit domain violation ({imp_label})"
            if not _eval_domain_inequality(imp_val, imp_op):
                return False, f"implicit domain violation ({imp_label}: {imp_expr} {imp_op} {imp_bound})"

    if isinstance(probe_points, list) and probe_points:
        for pt in probe_points[:8]:
            if not isinstance(pt, dict):
                continue
            subs = {symbols[k]: sp.Float(str(v)) for k, v in pt.items() if k in symbols and _is_safe_number(v)}
            if len(subs) == len(symbols):
                for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
                    if not all(s.is_real for s in (imp_expr.free_symbols | imp_bound.free_symbols)):
                        continue
                    try:
                        imp_val = sp.simplify(_safe_subs(imp_expr - imp_bound, subs))
                    except (ZeroDivisionError, TypeError, ValueError):
                        return False, f"implicit domain violation ({imp_label}) at {pt}"
                    if not _eval_domain_inequality(imp_val, imp_op):
                        return False, f"implicit domain violation ({imp_label}) at {pt}"

    for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
        free_syms = imp_expr.free_symbols | imp_bound.free_symbols
        if len(free_syms) != 1:
            continue
        sym = next(iter(free_syms))
        dom_set = _symbol_declared_domain_set(sym)
        if dom_set is None:
            continue
        diff_expr = imp_expr - imp_bound
        try:
            sols = sp.solveset(diff_expr, sym, domain=dom_set)
        except Exception:
            sols = sp.EmptySet
        if imp_op in ("!=", ">", "<") and sols is not sp.EmptySet and isinstance(
            sols, (sp.FiniteSet, sp.ImageSet, sp.Interval, sp.Union)
        ):
            return False, f"implicit domain violation ({imp_label}: {imp_expr} {imp_op} {imp_bound} fails in declared domain)"
        if imp_op in (">=", ">", "<=", "<") and isinstance(sols, sp.FiniteSet):
            for root_pt in list(sols)[:6]:
                try:
                    rv = float(root_pt.evalf())
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(rv):
                    continue
                for delta in (-0.5, 0.5):
                    cand = float(int(round(rv)) + (-1 if delta < 0 else 1)) if sym.is_integer else rv + delta
                    if sym.is_positive and cand <= 0:
                        continue
                    if sym.is_nonnegative and cand < 0:
                        continue
                    cand_expr = sp.Integer(int(cand)) if sym.is_integer else sp.Float(str(cand))
                    try:
                        imp_val = sp.simplify(_safe_subs(diff_expr, {sym: cand_expr}))
                    except (ZeroDivisionError, TypeError, ValueError):
                        return False, f"implicit domain violation ({imp_label}) near {rv}"
                    if not _eval_domain_inequality(imp_val, imp_op):
                        return False, f"implicit domain violation ({imp_label}) at {sym}={cand}"

    if symbols:
        half_pi = float(sp.pi / 2)
        for probe_val in (-10.0, -2.5, -1.0, 0.0, 0.5, 1.0, 2.0, 10.0, half_pi):
            subs = {}
            valid_probe = True
            for sym in symbols.values():
                if sym.is_real is not True:
                    valid_probe = False
                    break
                if sym.is_positive and probe_val <= 0:
                    valid_probe = False
                    break
                if sym.is_nonnegative and probe_val < 0:
                    valid_probe = False
                    break
                if sym.is_integer:
                    if abs(probe_val - round(probe_val)) > 1e-9:
                        valid_probe = False
                        break
                    subs[sym] = sp.Integer(int(round(probe_val)))
                else:
                    subs[sym] = sp.pi / 2 if abs(probe_val - half_pi) < 1e-12 else sp.Float(str(probe_val))
            if not valid_probe:
                continue
            for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
                if not all(s.is_real for s in (imp_expr.free_symbols | imp_bound.free_symbols)):
                    continue
                try:
                    imp_val = sp.simplify(_safe_subs(imp_expr - imp_bound, subs))
                except (ZeroDivisionError, TypeError, ValueError):
                    return False, f"implicit domain violation ({imp_label}) at probe={probe_val}"
                if not _eval_domain_inequality(imp_val, imp_op):
                    return False, f"implicit domain violation ({imp_label}) at probe={probe_val}"

    return True, ""


def _check_symbolic_residual(req: dict[str, Any]) -> tuple[str, str]:
    symbols = build_symbol_map(req.get("variables"))
    compiler = SafeMathAstCompiler(symbols)
    lhs, lhs_implicit = compiler.compile_expr_with_domain(req.get("lhs"))
    rhs, rhs_implicit = compiler.compile_expr_with_domain(req.get("rhs"))
    implicit_checks = lhs_implicit + rhs_implicit
    diff = sp.simplify(lhs - rhs)
    if diff == 0:
        ok_dom, dom_msg = _check_implicit_domains_globally(implicit_checks, symbols, req.get("probePoints"))
        if not ok_dom:
            return "failed", dom_msg
        return "passed", "symbolic residual simplified to 0"

    # Also test numeric counterexample probes on declared real/positive symbols so identities like
    # sqrt(x**2) == x on real x are caught explicitly as FAILED (not inconclusive)!
    test_points = req.get("probePoints")
    if isinstance(test_points, list) and test_points:
        for pt in test_points[:8]:
            if not isinstance(pt, dict):
                continue
            subs = {symbols[k]: sp.Float(str(v)) for k, v in pt.items() if k in symbols and _is_safe_number(v)}
            if len(subs) == len(symbols):
                val = complex(_safe_subs(diff, subs).evalf())
                if abs(val) > 1e-6:
                    return "failed", f"counterexample at {pt}: residual={val}"
    elif symbols:
        # Default sign-sensitive probes (include negative values for real symbols!)
        for probe_val in (-2.5, -1.0, 0.5, 2.0):
            subs = {}
            valid_probe = True
            for sym in symbols.values():
                if sym.is_positive and probe_val <= 0:
                    valid_probe = False
                    break
                if sym.is_nonnegative and probe_val < 0:
                    valid_probe = False
                    break
                if sym.is_integer:
                    subs[sym] = sp.Integer(int(round(probe_val)) or 1)
                else:
                    subs[sym] = sp.Float(str(probe_val))
            if not valid_probe:
                continue
            try:
                val = complex(_safe_subs(diff, subs).evalf())
                if math.isfinite(val.real) and math.isfinite(val.imag) and abs(val) > 1e-6:
                    return "failed", f"nonzero residual={val} at probe={probe_val}"
            except (TypeError, ValueError, ZeroDivisionError):
                continue

    return "failed", f"residual did not vanish: {str(diff)[:160]}"


def _check_ode_ic(req: dict[str, Any]) -> tuple[str, str]:
    indep = req.get("independentVar", "t")
    if not isinstance(indep, str) or not VALID_VAR_NAME_RE.match(indep):
        raise SandboxInputError("invalid_variable_name", "Invalid independentVar")
    extra_vars = dict(req.get("variables") or {})
    extra_vars[indep] = "real"
    symbols = build_symbol_map(extra_vars)
    t = symbols[indep]
    compiler = SafeMathAstCompiler(symbols)

    y_expr = compiler.compile_expr(req.get("solution"))
    dy_expr = sp.diff(y_expr, t)
    d2y_expr = sp.diff(dy_expr, t)

    # Compile ODE residual expression where y, dy, d2y are substituted with exact derivatives
    ode_symbols = dict(symbols)
    sym_y = sp.Symbol("_y_placeholder", real=True)
    sym_dy = sp.Symbol("_dy_placeholder", real=True)
    sym_d2y = sp.Symbol("_d2y_placeholder", real=True)
    ode_symbols["y"] = sym_y
    ode_symbols["dy"] = sym_dy
    ode_symbols["d2y"] = sym_d2y
    ode_compiler = SafeMathAstCompiler(ode_symbols)
    ode_residual_raw = ode_compiler.compile_expr(req.get("odeResidual"))
    ode_residual = sp.simplify(_safe_subs(ode_residual_raw, {sym_y: y_expr, sym_dy: dy_expr, sym_d2y: d2y_expr}))
    if ode_residual != 0:
        return "failed", f"ODE residual non-zero: {str(ode_residual)[:160]}"

    # Check initial conditions [{at, value, order: 0|1}]
    ics = req.get("initialConditions") or []
    if not isinstance(ics, list) or len(ics) > 6:
        raise SandboxInputError("invalid_initial_conditions", "initialConditions must be a list of <= 6 entries")
    for ic in ics:
        if not isinstance(ic, dict):
            raise SandboxInputError("invalid_initial_conditions", "each IC must be an object")
        order = ic.get("order", 0)
        if order not in (0, 1):
            raise SandboxInputError("invalid_initial_conditions", "IC order must be 0 or 1")
        at_expr = compiler.compile_expr(str(ic.get("at", "")))
        expected_expr = compiler.compile_expr(str(ic.get("value", "")))
        target = y_expr if order == 0 else dy_expr
        ic_diff = sp.simplify(_safe_subs(target, {t: at_expr}) - expected_expr)
        if ic_diff != 0:
            return "failed", f"IC order={order} at {at_expr} failed: diff={str(ic_diff)[:120]}"

    return "passed", "ODE residual and all initial conditions verified to 0"


def _eval_domain_inequality(val: sp.Expr, op: str) -> bool:
    if val is sp.nan or val is sp.zoo or val is sp.oo or val is -sp.oo:
        return False
    if not val.is_real:
        return False
    try:
        val_num = float(val.evalf())
    except (TypeError, ValueError):
        return False
    if not math.isfinite(val_num):
        return False
    return (
        (op == ">=" and val_num >= -1e-9)
        or (op == ">" and val_num > 1e-9)
        or (op == "<=" and val_num <= 1e-9)
        or (op == "<" and val_num < -1e-9)
        or (op == "!=" and abs(val_num) > 1e-9)
    )


def _check_domain_roots(req: dict[str, Any]) -> tuple[str, str]:
    var_name = req.get("variable", "x")
    if not isinstance(var_name, str) or not VALID_VAR_NAME_RE.match(var_name):
        raise SandboxInputError("invalid_variable_name", "Invalid variable name")
    symbols = build_symbol_map({var_name: "real"})
    x = symbols[var_name]
    compiler = SafeMathAstCompiler(symbols)

    lhs, lhs_implicit = compiler.compile_expr_with_domain(req.get("lhs"))
    rhs, rhs_implicit = compiler.compile_expr_with_domain(req.get("rhs"))
    implicit_checks = lhs_implicit + rhs_implicit
    roots = req.get("candidateRoots")
    if not isinstance(roots, list) or not (1 <= len(roots) <= MAX_CANDIDATE_ROOTS):
        raise SandboxInputError("invalid_roots", "candidateRoots must be a list of 1..16 expressions")

    constraints = req.get("domainConstraints") or []
    if not isinstance(constraints, list) or len(constraints) > MAX_CONSTRAINTS:
        raise SandboxInputError("invalid_constraints", "domainConstraints must be a list of <= 12 objects")

    root_compiler = SafeMathAstCompiler({})
    for raw_root in roots:
        r_expr = root_compiler.compile_expr(str(raw_root))
        if r_expr.is_real is not True or r_expr in (sp.oo, -sp.oo, sp.zoo, sp.nan):
            return "failed", f"candidate root {raw_root} is not a finite real number"
        try:
            r_float = float(r_expr.evalf())
        except (TypeError, ValueError):
            return "failed", f"candidate root {raw_root} is not a finite real number"
        if not math.isfinite(r_float):
            return "failed", f"candidate root {raw_root} is not a finite real number"
        # 1. Check every implicit AST domain constraint extracted BEFORE algebraic cancellation
        #    (catches (x-1)/(x-1)==1 at x=1, (x^2-1)/(x-1)==2 at x=1, log(x-2) at x<=2, sqrt(x-5)^2 at x<5!).
        for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
            try:
                imp_val = sp.simplify(_safe_subs(imp_expr, {x: r_expr}) - imp_bound)
            except (ZeroDivisionError, TypeError, ValueError):
                return "failed", f"root {raw_root} violates implicit domain ({imp_label})"
            if not _eval_domain_inequality(imp_val, imp_op):
                return "failed", f"root {raw_root} violates implicit domain ({imp_label}: {imp_expr} {imp_op} {imp_bound})"

        # 2. Check every explicit domain constraint (e.g. {"expr": "x + 2", "op": ">=", "bound": "0"})
        for c in constraints:
            if not isinstance(c, dict):
                raise SandboxInputError("invalid_constraints", "each constraint must be an object")
            op = c.get("op")
            if op not in (">=", ">", "<=", "<", "!="):
                raise SandboxInputError("invalid_constraints", f"unsupported constraint op: {op!r}")
            c_expr = _safe_subs(compiler.compile_expr(str(c.get("expr", ""))), {x: r_expr})
            c_bound = _safe_subs(compiler.compile_expr(str(c.get("bound", "0"))), {x: r_expr})
            c_val = sp.simplify(c_expr - c_bound)
            if not _eval_domain_inequality(c_val, op):
                return "failed", f"root {raw_root} violates domain constraint ({c.get('expr')} {op} {c.get('bound')})"

        # 3. Check original unsquared equation lhs(r) == rhs(r) (catches extraneous roots!)
        lv = _safe_subs(lhs, {x: r_expr})
        rv = _safe_subs(rhs, {x: r_expr})
        if not (lv.is_real and rv.is_real):
            return "failed", f"root {raw_root} produces non-real equation evaluation"
        residual = sp.simplify(lv - rv)
        if residual != 0:
            try:
                if abs(complex(residual.evalf())) > 1e-9:
                    return "failed", f"extraneous root {raw_root}: residual={str(residual)[:120]}"
            except (TypeError, ValueError):
                return "failed", f"extraneous root {raw_root}: residual={str(residual)[:120]}"

    return "passed", f"all {len(roots)} candidate root(s) satisfy domain and exact equation"


# Exact SI 7-base-unit exponent table: (kg, m, s, A, K, mol, cd) + scale factor to SI base
_SI_UNITS: dict[str, tuple[float, tuple[int, int, int, int, int, int, int]]] = {
    "1": (1.0, (0, 0, 0, 0, 0, 0, 0)),
    "kg": (1.0, (1, 0, 0, 0, 0, 0, 0)),
    "g": (1e-3, (1, 0, 0, 0, 0, 0, 0)),
    "mg": (1e-6, (1, 0, 0, 0, 0, 0, 0)),
    "m": (1.0, (0, 1, 0, 0, 0, 0, 0)),
    "km": (1e3, (0, 1, 0, 0, 0, 0, 0)),
    "cm": (1e-2, (0, 1, 0, 0, 0, 0, 0)),
    "mm": (1e-3, (0, 1, 0, 0, 0, 0, 0)),
    "s": (1.0, (0, 0, 1, 0, 0, 0, 0)),
    "ms": (1e-3, (0, 0, 1, 0, 0, 0, 0)),
    "min": (60.0, (0, 0, 1, 0, 0, 0, 0)),
    "h": (3600.0, (0, 0, 1, 0, 0, 0, 0)),
    "A": (1.0, (0, 0, 0, 1, 0, 0, 0)),
    "mA": (1e-3, (0, 0, 0, 1, 0, 0, 0)),
    "K": (1.0, (0, 0, 0, 0, 1, 0, 0)),
    "mol": (1.0, (0, 0, 0, 0, 0, 1, 0)),
    "cd": (1.0, (0, 0, 0, 0, 0, 0, 1)),
    "L": (1e-3, (0, 3, 0, 0, 0, 0, 0)),
    "Hz": (1.0, (0, 0, -1, 0, 0, 0, 0)),
    "N": (1.0, (1, 1, -2, 0, 0, 0, 0)),
    "J": (1.0, (1, 2, -2, 0, 0, 0, 0)),
    "kJ": (1e3, (1, 2, -2, 0, 0, 0, 0)),
    "W": (1.0, (1, 2, -3, 0, 0, 0, 0)),
    "kW": (1e3, (1, 2, -3, 0, 0, 0, 0)),
    "Pa": (1.0, (1, -1, -2, 0, 0, 0, 0)),
    "kPa": (1e3, (1, -1, -2, 0, 0, 0, 0)),
    "C": (1.0, (0, 0, 1, 1, 0, 0, 0)),
    "V": (1.0, (1, 2, -3, -1, 0, 0, 0)),
    "mV": (1e-3, (1, 2, -3, -1, 0, 0, 0)),
    "kV": (1e3, (1, 2, -3, -1, 0, 0, 0)),
    "Ohm": (1.0, (1, 2, -3, -2, 0, 0, 0)),
    "F": (1.0, (-1, -2, 4, 2, 0, 0, 0)),
    "T": (1.0, (1, 0, -2, -1, 0, 0, 0)),
    "H": (1.0, (1, 2, -2, -2, 0, 0, 0)),
}


def _eval_unit_expr_si(expr_str: str) -> tuple[float, tuple[int, ...]]:
    """Parses multiplicative unit expressions (e.g. 'kg*m/s**2', 'V*A') via strict AST whitelist."""
    if not isinstance(expr_str, str) or not expr_str.strip() or len(expr_str) > 200 or "__" in expr_str:
        raise SandboxInputError("invalid_unit_expr", f"Invalid unit expression: {expr_str!r}")
    try:
        tree = ast.parse(expr_str.strip(), mode="eval")
    except SyntaxError as exc:
        raise SandboxInputError("invalid_unit_expr", f"Malformed unit syntax: {exc.msg}") from None

    def walk(node: ast.AST, depth: int) -> tuple[float, tuple[int, ...]]:
        if depth > 12:
            raise SandboxInputError("invalid_unit_expr", "Unit expression too deep")
        if isinstance(node, ast.Constant) and node.value == 1:
            return (1.0, (0, 0, 0, 0, 0, 0, 0))
        if isinstance(node, ast.Name):
            if node.id not in _SI_UNITS:
                raise SandboxInputError("unknown_unit", f"Unknown SI unit: {node.id}")
            return _SI_UNITS[node.id]
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Mult):
                s1, d1 = walk(node.left, depth + 1)
                s2, d2 = walk(node.right, depth + 1)
                return (s1 * s2, tuple(a + b for a, b in zip(d1, d2)))
            if isinstance(node.op, ast.Div):
                s1, d1 = walk(node.left, depth + 1)
                s2, d2 = walk(node.right, depth + 1)
                return (s1 / s2, tuple(a - b for a, b in zip(d1, d2)))
            if isinstance(node.op, ast.Pow):
                s1, d1 = walk(node.left, depth + 1)
                exp_node = node.right
                exp_val: int
                if isinstance(exp_node, ast.Constant) and isinstance(exp_node.value, int) and not isinstance(exp_node.value, bool):
                    exp_val = exp_node.value
                elif isinstance(exp_node, ast.UnaryOp) and isinstance(exp_node.op, ast.USub) and isinstance(exp_node.operand, ast.Constant) and isinstance(exp_node.operand.value, int):
                    exp_val = -exp_node.operand.value
                else:
                    raise SandboxInputError("invalid_unit_exponent", "Unit exponent must be a small integer")
                if abs(exp_val) > 12:
                    raise SandboxInputError("invalid_unit_exponent", "Unit exponent out of [-12, 12]")
                return (s1 ** exp_val, tuple(a * exp_val for a in d1))
        raise SandboxInputError("invalid_unit_expr", f"Unsupported unit AST node: {type(node).__name__}")

    return walk(tree.body, 1)


def _check_unit_dimensional(req: dict[str, Any]) -> tuple[str, str]:
    lhs_unit = req.get("lhsUnit")
    rhs_unit = req.get("rhsUnit")
    lhs_val = req.get("lhsValue")
    rhs_val = req.get("rhsValue")
    raw_rtol = req.get("rtol", 1e-6)
    if not _is_safe_number(raw_rtol) or float(raw_rtol) < 0.0 or float(raw_rtol) > 1.0:
        raise SandboxInputError("invalid_tolerance", "rtol must be a finite number in [0, 1]")
    rtol = float(raw_rtol)

    s1, d1 = _eval_unit_expr_si(lhs_unit)
    s2, d2 = _eval_unit_expr_si(rhs_unit)

    if d1 != d2:
        return "failed", f"dimensional mismatch: {lhs_unit} {d1} != {rhs_unit} {d2}"

    if lhs_val is not None or rhs_val is not None:
        if not (_is_safe_number(lhs_val) and _is_safe_number(rhs_val)):
            raise SandboxInputError("invalid_unit_value", "lhsValue and rhsValue must be finite numbers")
        si_lhs = float(lhs_val) * s1
        si_rhs = float(rhs_val) * s2
        if not math.isclose(si_lhs, si_rhs, rel_tol=rtol, abs_tol=1e-12):
            return "failed", f"unit-converted magnitude mismatch: {si_lhs} != {si_rhs} (SI)"
        return "passed", f"dimensions {d1} and SI magnitude {si_lhs} match"

    return "passed", f"dimensions match exactly: {d1}"


def _check_numerical_tolerance(req: dict[str, Any]) -> tuple[str, str]:
    bindings = req.get("bindings") or {}
    if not isinstance(bindings, dict) or len(bindings) > MAX_VARIABLES:
        raise SandboxInputError("invalid_bindings", "bindings must be a numeric object with <= 12 entries")
    var_domains = {k: "real" for k in bindings.keys()}
    symbols = build_symbol_map(var_domains)
    compiler = SafeMathAstCompiler(symbols)

    lhs, lhs_implicit = compiler.compile_expr_with_domain(req.get("lhs"))
    rhs, rhs_implicit = compiler.compile_expr_with_domain(req.get("rhs"))
    implicit_checks = lhs_implicit + rhs_implicit
    atol = float(req.get("atol", 1e-6))
    rtol = float(req.get("rtol", 1e-5))
    if not (_is_safe_number(atol) and _is_safe_number(rtol) and atol >= 0 and rtol >= 0):
        raise SandboxInputError("invalid_tolerance", "atol and rtol must be non-negative finite numbers")

    subs = {}
    for k, v in bindings.items():
        if not _is_safe_number(v):
            raise SandboxInputError("invalid_bindings", f"binding {k} must be a finite number")
        subs[symbols[k]] = sp.Float(str(v))

    for imp_expr, imp_op, imp_bound, imp_label in implicit_checks:
        try:
            imp_val = sp.simplify(_safe_subs(imp_expr - imp_bound, subs))
        except (ZeroDivisionError, TypeError, ValueError):
            return "failed", f"numerical binding violates implicit domain ({imp_label})"
        if not _eval_domain_inequality(imp_val, imp_op):
            return "failed", f"numerical binding violates implicit domain ({imp_label}: {imp_expr} {imp_op} {imp_bound})"

    lv = complex(_safe_subs(lhs, subs).evalf())
    rv = complex(_safe_subs(rhs, subs).evalf())
    if not (math.isfinite(lv.real) and math.isfinite(lv.imag) and math.isfinite(rv.real) and math.isfinite(rv.imag)):
        return "failed", "non-finite numerical evaluation"
    err = abs(lv - rv)
    limit = atol + rtol * abs(rv)
    if err <= limit:
        return "passed", f"numerical error {err:.3e} <= {limit:.3e}"
    return "failed", f"numerical error {err:.3e} > {limit:.3e} (lhs={lv}, rhs={rv})"


def _extract_contract_binding(req: dict[str, Any]) -> dict[str, str | None]:
    """Extracts and strictly validates optional problem & AnswerRevision contract bindings."""
    out: dict[str, str | None] = {
        "problemDigest": None,
        "answerRevisionDigest": None,
        "originalProblemRef": None,
    }
    for digest_key in ("problemDigest", "answerRevisionDigest"):
        raw = req.get(digest_key)
        if raw is not None:
            if not isinstance(raw, str) or not SHA256_HEX_RE.match(raw):
                raise SandboxInputError("invalid_contract_binding", f"{digest_key} must be a 64-char lowercase hex SHA-256")
            out[digest_key] = raw
    raw_ref = req.get("originalProblemRef")
    if raw_ref is not None:
        if not isinstance(raw_ref, str) or not SAFE_PROBLEM_REF_RE.match(raw_ref):
            raise SandboxInputError("invalid_contract_binding", "originalProblemRef must be a bounded safe identifier")
        out["originalProblemRef"] = raw_ref
    return out


def execute_sandbox_request(req: Any) -> dict[str, Any]:
    started = time.monotonic()
    tool_versions = {
        "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "sympy": getattr(sp, "__version__", "unknown"),
        "numpy": NUMPY_VERSION,
        "scipy": SCIPY_VERSION,
        "pint": PINT_VERSION or "builtin-si-exact",
    }

    if not isinstance(req, dict):
        return _finalize_receipt("unsupported", "invalid_request_object", "Request must be a JSON object", tool_versions, {}, started)

    kind = req.get("kind")
    if kind not in ALLOWED_KINDS:
        return _finalize_receipt("unsupported", "unsupported_kind", f"Unsupported check kind: {kind!r}", tool_versions, {}, started)

    domain_assumptions = {
        "variables": req.get("variables") or {},
        "domainConstraints": req.get("domainConstraints") or [],
    }

    contract_binding: dict[str, str | None] | None = None
    try:
        contract_binding = _extract_contract_binding(req)
        if kind == "symbolic_residual":
            status, summary = _check_symbolic_residual(req)
        elif kind == "ode_ic_check":
            status, summary = _check_ode_ic(req)
        elif kind == "domain_roots_check":
            status, summary = _check_domain_roots(req)
        elif kind == "unit_dimensional_check":
            status, summary = _check_unit_dimensional(req)
        elif kind == "numerical_tolerance_check":
            status, summary = _check_numerical_tolerance(req)
        else:
            status, summary = "unsupported", f"Unsupported kind: {kind}"
        return _finalize_receipt(status, kind, summary, tool_versions, domain_assumptions, started, contract_binding)
    except SandboxInputError as exc:
        return _finalize_receipt("failed", exc.code, str(exc), tool_versions, domain_assumptions, started, contract_binding)
    except (ZeroDivisionError, OverflowError, ValueError, TypeError) as exc:
        return _finalize_receipt("inconclusive", "math_evaluation_error", str(exc)[:180], tool_versions, domain_assumptions, started, contract_binding)


def _finalize_receipt(
    status: str,
    check_kind: str,
    summary: str,
    tool_versions: dict[str, Any],
    domain_assumptions: dict[str, Any],
    started: float,
    contract_binding: dict[str, str | None] | None = None,
) -> dict[str, Any]:
    duration_ms = max(0, int((time.monotonic() - started) * 1000))
    body: dict[str, Any] = {
        "status": status,
        "checkKind": check_kind,
        "residualSummary": summary[:240],
        "toolVersions": tool_versions,
        "domainAssumptions": domain_assumptions,
    }
    if contract_binding and any(v is not None for v in contract_binding.values()):
        body["contractBinding"] = contract_binding
    digest = sha256(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
    return {**body, "durationMs": duration_ms, "receiptDigest": digest}


def _reject_nonfinite_json(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant forbidden: {token}")


def _apply_in_container_limits() -> None:
    """Enforce independent in-process CPU, memory, and wall-clock limits on POSIX (#4, F-05f2f204a1, PR B1)."""
    import os
    try:
        import resource
        cur_cpu_soft, cur_cpu_hard = resource.getrlimit(resource.RLIMIT_CPU)
        target_cpu = 8 if cur_cpu_soft == resource.RLIM_INFINITY else min(8, cur_cpu_soft)
        target_cpu_hard = 8 if cur_cpu_hard == resource.RLIM_INFINITY else min(8, cur_cpu_hard)
        resource.setrlimit(resource.RLIMIT_CPU, (min(target_cpu, target_cpu_hard), target_cpu_hard))

        # Benchmarked RLIMIT_AS cap (default 1024 MiB so OpenBLAS/NumPy/SciPy virtual mappings succeed reliably
        # while capping memory bombs; never loosens a stricter launcher-applied limit).
        try:
            raw_mb = int(os.environ.get("GETSTUDY_SCI_RLIMIT_AS_MB", "1024").strip() or "1024")
        except ValueError:
            raw_mb = 1024
        bounded_mb = max(256, min(2048, raw_mb))
        as_bytes = bounded_mb * 1024 * 1024
        try:
            cur_as_soft, cur_as_hard = resource.getrlimit(resource.RLIMIT_AS)
            target_as_hard = as_bytes if cur_as_hard == resource.RLIM_INFINITY else min(as_bytes, cur_as_hard)
            target_as_soft = target_as_hard if cur_as_soft == resource.RLIM_INFINITY else min(target_as_hard, cur_as_soft)
            resource.setrlimit(resource.RLIMIT_AS, (target_as_soft, target_as_hard))
        except (ValueError, OSError):
            pass
    except ImportError:
        pass
    try:
        import signal
        if hasattr(signal, "SIGALRM"):
            signal.alarm(8)
    except (ImportError, ValueError, OSError):
        pass


def main() -> int:
    _apply_in_container_limits()
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        out = _finalize_receipt("failed", "request_too_large", f"Request exceeds {MAX_REQUEST_BYTES} bytes", {}, {}, time.monotonic())
        sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
        return 0
    try:
        payload = json.loads(raw.decode("utf-8"), parse_constant=_reject_nonfinite_json)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        out = _finalize_receipt("failed", "invalid_json", "Stdin must be valid finite UTF-8 JSON", {}, {}, time.monotonic())
        sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
        return 0

    result = execute_sandbox_request(payload)
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
