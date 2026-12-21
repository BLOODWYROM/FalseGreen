import subprocess
import sys
from pathlib import Path

import pytest

from engine import _pytest_worker
from engine.executor import WORKER_FLAG, Evidence
from engine.verification import Outcome

WORKER = Path(_pytest_worker.__file__).resolve()
TARGET = Path("demo.py")
TESTS = Path("tests/test_demo.py")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    (root / TESTS.parent).mkdir(parents=True)
    (root / TARGET).write_text("value = 42\n")
    suite = (
        "import demo\nfrom pathlib import Path\nPath('collected').touch()\n"
        "def test_value(): assert demo.value == 42\n"
    )
    (root / TESTS).write_text(suite)
    (tmp_path / "outside.py").write_text(suite)
    (root / "link.py").symlink_to(tmp_path / "outside.py")
    (root / "demo.txt").touch()
    return root


def run_worker(project: Path, *args: Path, generated: str | None = None) -> int:
    env = {WORKER_FLAG: "1", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"}
    if generated is not None:
        env["FALSEGREEN_GENERATED"] = generated
    return subprocess.run(
        [sys.executable, "-I", "-B", WORKER, *args],
        cwd=project,
        env=env,
        timeout=15,
        check=False,
    ).returncode


@pytest.mark.parametrize(
    "target, tests",
    [
        (Path("../outside.py"), TESTS),
        (TARGET, Path("../outside.py")),
        (Path("link.py"), TESTS),
        (TARGET, Path("link.py")),
        (Path("missing.py"), TESTS),
        (TARGET, Path("missing.py")),
        (Path("demo.txt"), TESTS),
        (TARGET, Path("demo.txt")),
    ],
)
def test_invalid_selection_rejected_before_collection(
    project: Path, target: Path, tests: Path
) -> None:
    assert run_worker(project, target, tests) == pytest.ExitCode.USAGE_ERROR
    assert not (project / "collected").exists()
    assert not (project.parent / "evidence.json").exists()


@pytest.mark.parametrize("generated", ["", "tests", "demo.py", "demo.txt", "../outside.py"])
def test_invalid_generated_file_rejected_before_collection(project: Path, generated: str) -> None:
    assert run_worker(project, TARGET, TESTS, generated=generated) == pytest.ExitCode.USAGE_ERROR
    assert not (project / "collected").exists()
    assert not (project.parent / "evidence.json").exists()


def test_absolute_paths_rejected_even_inside_project(project: Path) -> None:
    assert run_worker(project, project / TARGET, TESTS) == pytest.ExitCode.USAGE_ERROR
    assert run_worker(project, TARGET, project / TESTS) == pytest.ExitCode.USAGE_ERROR
    assert not (project / "collected").exists()


def test_external_output_argument_rejected(project: Path) -> None:
    external = project.parent / "external.json"
    assert run_worker(project, TARGET, TESTS, external) == pytest.ExitCode.USAGE_ERROR
    assert not external.exists()
    assert not (project.parent / "evidence.json").exists()
    assert not (project / "collected").exists()


def test_worker_writes_evidence_to_attempt_directory(project: Path) -> None:
    status = run_worker(project, TARGET, TESTS.parent)
    assert status == 0
    evidence = Evidence.model_validate_json((project.parent / "evidence.json").read_bytes())
    assert evidence.classify(status) is Outcome.PASSED
    assert evidence.collected == ("tests/test_demo.py::test_value",)
