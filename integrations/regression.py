"""A small, positive grammar for Tirion-authored pytest files. Never evaluate input."""

import ast
import math
import re
from pathlib import Path

from engine.verification import AssertionSite, Outcome

GENERATED = Path("test_falsegreen_regression.py")
TARGETS = {
    "validate_selection": "engine/isolation.py",
    "ExecutionPolicy.should_retry": "engine/policies.py",
    "ExecutionPolicy.execution_timeout": "engine/policies.py",
}


def _require(condition: bool) -> None:
    if not condition:
        raise ValueError("outside the regression test grammar")


def _same(node: ast.AST, expression: str) -> bool:
    return ast.dump(node) == ast.dump(ast.parse(expression, mode="eval").body)


def _literal(node: ast.AST):
    match node:
        case ast.Constant(value=value) if type(value) in (str, int, float, bool):
            return value
        case ast.UnaryOp(op=ast.USub(), operand=ast.Constant(value=value)) if type(value) in (
            int,
            float,
        ):
            return -value
    raise ValueError("expected a literal")


def _import(node: ast.AST, module: str, symbol: str) -> bool:
    return (
        isinstance(node, ast.ImportFrom)
        and node.level == 0
        and node.module == module
        and len(node.names) == 1
        and node.names[0].name == symbol
        and node.names[0].asname is None
    )


def _assignment(node: ast.stmt, name: str, value: str) -> bool:
    return (
        isinstance(node, ast.Assign)
        and len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name)
        and node.targets[0].id == name
        and _literal(node.value) == value
    )


def _selection(body: list[ast.stmt], actual: ast.expr, expected: object) -> list:
    setup = [
        '(tmp_path / "demo.py").touch()',
        '(tmp_path / "tests").mkdir()',
        '(tmp_path / "tests/test_demo.py").touch()',
    ]
    _require(len(body) == 4 and _same(actual, "actual") and expected in ("accepted", "ValueError"))
    for statement, operation in zip(body[:3], setup, strict=True):
        _require(isinstance(statement, ast.Expr) and _same(statement.value, operation))
    # A bare call raising ValueError would be a crash, not assertion evidence.
    match body[-1]:
        case ast.Try(
            body=[ast.Expr(value=call)],
            handlers=[ast.ExceptHandler(type=error, name=None, body=[rejected])],
            orelse=[accepted],
            finalbody=[],
        ):
            _require(error is not None and _same(error, "ValueError"))
            _require(_assignment(rejected, "actual", "ValueError"))
            _require(_assignment(accepted, "actual", "accepted"))
            paths = ("tests/test_demo.py", "tests", "demo.py")
            for path in paths:
                if _same(call, f'validate_selection(tmp_path, Path("demo.py"), Path({path!r}))'):
                    return ["demo.py", path]
            raise ValueError("unsupported test selection")
        case _:
            raise ValueError("expected a single selection check")


def _policy(body: list[ast.stmt], actual: ast.expr, expected: object, method: str) -> list:
    catches_timeout = method == "ExecutionPolicy.execution_timeout" and len(body) == 2
    if catches_timeout:
        match body.pop():
            case ast.Try(
                body=[ast.Assign(targets=[ast.Name(id="actual")], value=call)],
                handlers=[
                    ast.ExceptHandler(type=ast.Name(id="TimeoutError"), name=None, body=[err])
                ],
                orelse=[],
                finalbody=[],
            ):
                _require(_same(actual, "actual") and _assignment(err, "actual", "TimeoutError"))
                actual = call
            case _:
                raise ValueError("expected a timeout check")
    match body:
        case [
            ast.Assign(
                targets=[ast.Name(id="policy")],
                value=ast.Call(
                    func=ast.Name(id="ExecutionPolicy"),
                    args=[],
                    keywords=[ast.keyword(arg=key, value=n)],
                ),
            )
        ]:
            limit = _literal(n)
        case _:
            raise ValueError("expected one policy constructor")
    if method == "ExecutionPolicy.should_retry":
        _require(key == "max_retries" and type(limit) is int and 0 <= limit <= 2**53 - 1)
        match actual:
            case ast.Call(args=[outcome], keywords=[ast.keyword(arg="retries_used", value=count)]):
                used = _literal(count)
                _require(type(used) is int and 0 <= used <= 2**53 - 1 and type(expected) is bool)
                _require(_same(actual.func, "policy.should_retry"))
                for item in Outcome:
                    if _same(outcome, f"Outcome.{item.name}"):
                        return [limit, item.name, used]
                raise ValueError("unsupported retry outcome")
            case _:
                raise ValueError("expected a retry check")
    else:
        _require(method == "ExecutionPolicy.execution_timeout" and key == "timeout_seconds")
        match actual:
            case ast.Call(args=[], keywords=[ast.keyword(arg="remaining_seconds", value=time)]):
                _require(_same(actual.func, "policy.execution_timeout"))
                remaining = _literal(time)
                for number in (limit, remaining):
                    _require(type(number) in (int, float) and math.isfinite(number))
                _require(limit > 0)
                if remaining <= 0:
                    # A bare call would raise before the assertion could be observed.
                    _require(catches_timeout and expected == "TimeoutError")
                else:
                    _require(type(expected) in (int, float) and expected == min(limit, remaining))
                return [limit, remaining]
            case _:
                raise ValueError("expected a timeout check")


def validate(text: str, function: str, proposal: dict | None = None) -> AssertionSite:
    _require(isinstance(function, str) and function in TARGETS)
    _require(isinstance(text, str))
    try:
        return _validate(text, function, proposal)
    except (SyntaxError, OverflowError, RecursionError) as exc:
        raise ValueError("invalid regression test") from exc


def _validate(text: str, function: str, proposal: dict | None) -> AssertionSite:
    # Disallow encoding declarations, hidden comments and alternate identifier spellings.
    _require(0 < len(text) <= 4096 and text.isascii() and "#" not in text and "\\" not in text)
    *imports, test = ast.parse(text).body
    selection = function == "validate_selection"
    allowed = [("engine.policies", "ExecutionPolicy")]
    if selection:
        allowed = [("pathlib", "Path"), ("engine.isolation", "validate_selection")]
    elif function == "ExecutionPolicy.should_retry":
        allowed.append(("engine.verification", "Outcome"))
    _require(len(imports) == len(allowed))
    for module, symbol in allowed:
        _require(any(_import(node, module, symbol) for node in imports))
    _require(isinstance(test, ast.FunctionDef) and not test.decorator_list and not test.type_params)
    _require(re.fullmatch(r"test_[a-z_]{1,64}", test.name) is not None)
    _require(test.returns is None or _same(test.returns, "None"))
    params = "tmp_path" if selection else ""
    _require(ast.dump(test.args) == ast.dump(ast.parse(f"def f({params}): pass").body[0].args))
    *body, assertion = test.body
    match assertion:
        case ast.Assert(
            test=ast.Compare(left=actual, ops=[ast.Eq()], comparators=[value]), msg=None
        ):
            expected = _literal(value)
        case _:
            raise ValueError("expected one direct equality assertion")
    if selection:
        inputs = _selection(body, actual, expected)
    else:
        inputs = _policy(body, actual, expected, function)
    if proposal is not None:
        _require(proposal == {"kind": "case", "inputs": inputs, "expected": expected})
        # Python equality alone conflates True with 1 and False with 0.
        for given, parsed in zip(
            [*proposal["inputs"], proposal["expected"]], [*inputs, expected], strict=True
        ):
            _require(isinstance(given, bool) == isinstance(parsed, bool))
    return AssertionSite(node_id=f"{GENERATED}::{test.name}", assertion_id=str(assertion.lineno))
