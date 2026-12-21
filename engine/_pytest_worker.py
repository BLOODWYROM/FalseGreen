"""Standalone pytest hook plugin, launched with -I outside the selected package."""

import ast
import hashlib
import json
import os
import sys
from pathlib import Path

import pytest


def _node_id(node: str) -> str:
    # Parametrization IDs can include arbitrary fixture input. Keep identity, not values.
    name, separator, params = node.partition("[")
    if not separator:
        return name
    return f"{name}[{hashlib.sha256(params.encode()).hexdigest()[:16]}]"


def _test_assertion(item: pytest.Item, call: pytest.CallInfo[None]) -> bool:
    error = call.excinfo
    if call.when != "call" or error is None:
        return False
    test_code = getattr(getattr(item, "obj", None), "__code__", None)
    # A missing exception and a mismatched expectation have different pytest
    # traceback tails. Require the context manager to exit directly in the test.
    frames = [entry.frame.raw.f_code for entry in error.traceback[-3:]]
    if error.type is pytest.raises.Exception:
        return (
            len(frames) == 3
            and frames[0] is test_code
            and frames[1] is pytest.RaisesExc.__exit__.__code__
            and frames[2] is pytest.fail.__call__.__code__
        )
    if error.type is not AssertionError:
        return False
    if len(frames) >= 2 and frames[-1] is pytest.RaisesExc.__exit__.__code__:
        return frames[-2] is test_code
    last = error.traceback[-1]
    if last.frame.raw.f_code is not test_code:
        return False  # includes AssertionError raised inside the implementation or a helper
    tree = ast.parse(item.path.read_bytes())
    return any(
        isinstance(node, ast.Assert) and node.lineno == last.lineno + 1 for node in ast.walk(tree)
    )


class Recorder:
    def __init__(self) -> None:
        self.collected: list[str] = []
        self.passed: list[str] = []
        self.failed_assertions: list[str] = []
        self.skipped: list[str] = []
        self.errors: list[str] = []
        self.collection_errors: list[str] = []
        self.completed: list[str] = []

    def pytest_collection_finish(self, session: pytest.Session) -> None:
        self.collected = [_node_id(item.nodeid) for item in session.items]

    def pytest_collectreport(self, report: pytest.CollectReport) -> None:
        if report.failed:
            self.collection_errors.append(_node_id(report.nodeid))
        elif report.skipped:
            self.skipped.append(_node_id(report.nodeid))

    @pytest.hookimpl(tryfirst=True)
    def pytest_runtest_makereport(self, item: pytest.Item, call: pytest.CallInfo[None]) -> None:
        if _test_assertion(item, call):
            self.failed_assertions.append(_node_id(item.nodeid))

    def pytest_runtest_logreport(self, report: pytest.TestReport) -> None:
        node = _node_id(report.nodeid)
        if report.when == "teardown":
            self.completed.append(node)
        if report.skipped or hasattr(report, "wasxfail"):
            self.skipped.append(node)
        elif report.failed:
            if report.when != "call" or node not in self.failed_assertions:
                self.errors.append(node)
        elif report.when == "call":
            self.passed.append(node)


class AssertionObserver:
    """Observe only direct assertions in the separately validated regression file."""

    def __init__(self, generated: Path) -> None:
        self.generated = generated
        self.sites: list[dict[str, str]] = []

    def pytest_assertion_pass(self, item: pytest.Item, lineno: int) -> None:
        if item.path == self.generated:
            self.sites.append({"node_id": _node_id(item.nodeid), "assertion_id": str(lineno)})

    def pytest_runtest_makereport(self, item: pytest.Item, call: pytest.CallInfo[None]) -> None:
        if item.path == self.generated and call.excinfo and _test_assertion(item, call):
            line = call.excinfo.traceback[-1].lineno + 1
            self.sites.append({"node_id": _node_id(item.nodeid), "assertion_id": str(line)})


def _project_path(root: Path, path: Path) -> Path:
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError("expected a project-relative path")
    resolved = (root / path).resolve(strict=True)
    if not resolved.is_relative_to(root) or "::" in str(resolved):
        raise ValueError("expected a path inside the project")
    return resolved


def main(target: Path, tests: Path) -> int:
    root = Path.cwd()
    try:
        target = _project_path(root, target)
        tests = _project_path(root, tests)
        if not target.is_file() or target.suffix != ".py":
            return pytest.ExitCode.USAGE_ERROR
        if not tests.is_dir() and not (tests.is_file() and tests.suffix == ".py"):
            return pytest.ExitCode.USAGE_ERROR
        generated = None
        if "FALSEGREEN_GENERATED" in os.environ:
            generated = _project_path(root, Path(os.environ["FALSEGREEN_GENERATED"]))
            if generated == target or not generated.is_file() or generated.suffix != ".py":
                return pytest.ExitCode.USAGE_ERROR
    except (OSError, ValueError):
        return pytest.ExitCode.USAGE_ERROR

    sys.path.insert(0, str(root))
    recorder = Recorder()
    plugins: list[object] = [recorder]
    options = ["--confcutdir=.", "-p", "no:cacheprovider", "-s", "-q"]
    paths = [str(tests)]
    observer = None
    if generated is not None:
        observer = AssertionObserver(generated)
        plugins.append(observer)
        options.extend(["-o", "enable_assertion_pass_hook=true"])
        if tests != generated:
            paths.append(str(generated))
    status = pytest.main([*options, "--", *paths], plugins=plugins)
    parts = target.relative_to(root).with_suffix("").parts
    name = ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
    module = sys.modules.get(name)
    origin = getattr(module, "__file__", None)
    imported = bool(origin and Path(origin).resolve() == target)
    with (root.parent / "evidence.json").open("x", encoding="utf-8") as output:
        evidence = {**vars(recorder), "target_imported": imported}
        if observer:
            evidence["observed"] = observer.sites
        json.dump(evidence, output)
    return int(status)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(pytest.ExitCode.USAGE_ERROR)
    sys.exit(main(Path(sys.argv[1]), Path(sys.argv[2])))
