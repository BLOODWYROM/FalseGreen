import json
from pathlib import Path

import pytest

from engine.executor import Attempt, Evidence
from integrations import omega_reports
from integrations.repair import repair

REPORT = "a" * 32
TARGET = "engine/isolation.py"
TESTS = "tests/test_isolation.py"


@pytest.fixture
def report(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    folder = tmp_path / "runs" / REPORT
    folder.mkdir(parents=True)
    (folder / "mutations.json").write_text("[]")
    return folder / "summary.json"


@pytest.mark.parametrize(
    "field, value",
    [
        ("target", "../engine/isolation.py"),
        ("target", "engine/./isolation.py"),
        ("target", "engine/executor.py"),
        ("target", "engine/policies.py"),  # supported target but wrong suite
        ("target", [TARGET]),
        ("tests", None),
        ("tests", "tests//test_isolation.py"),
        ("tests", "tests/../tests/test_isolation.py"),
        ("tests", "/tmp/test_isolation.py"),
        ("tests", "tests/test_isolation.py\x00"),
        ("tests", "tests/private_config.py"),
        ("tests", "tests/unknown.py"),
        ("tests", "tests/test_isolation.py::test_example"),
        ("tests", "--help"),
    ],
)
def test_untrusted_selection_never_reaches_path_checks(
    report: Path, field: str, value: object, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_summary(report, TARGET, TESTS)
    summary = json.loads(report.read_text())
    summary[field] = value
    report.write_text(json.dumps(summary))

    def unexpected(*args):
        pytest.fail("untrusted selection reached filesystem validation")

    monkeypatch.setattr(omega_reports, "validate_selection", unexpected)
    with pytest.raises(ValueError, match="unsupported report selection"):
        omega_reports.survivors(REPORT)
    with pytest.raises(ValueError, match="unsupported report selection"):
        repair({"report": REPORT})
    with pytest.raises(ValueError, match="unsupported report selection"):
        omega_reports.report_selection(summary)


def write_summary(report: Path, target: str, tests: str) -> None:
    nodes = (f"{tests}::test_example",)
    evidence = Evidence(
        collected=nodes,
        completed=nodes,
        passed=nodes,
        failed_assertions=(),
        skipped=(),
        errors=(),
        collection_errors=(),
        target_imported=True,
    )
    baseline = Attempt(duration_seconds=0.1, exit_status=0, evidence=evidence)
    summary = {
        "run_id": REPORT,
        "target": target,
        "tests": tests,
        "status": "COMPLETED",
        "baseline_attempts": [baseline.model_dump()],
        "baseline_status": "PASSED",
        "executed": 0,
        "survived": 0,
        "detected": 0,
        "inconclusive": 0,
        "discovered": 0,
        "settings": {"max_mutants": 10},
    }
    report.write_text(json.dumps(summary))


@pytest.mark.parametrize(
    "target, tests",
    [
        (TARGET, TESTS),
        (TARGET, "tests"),
        ("engine/policies.py", "tests/test_policies.py"),
        ("engine/policies.py", "tests"),
    ],
)
def test_fixed_selections_still_accept_files_and_directories(
    report: Path, target: str, tests: str
) -> None:
    Path("engine").mkdir()
    Path(target).write_text("pass\n")
    Path("tests").mkdir()
    if tests != "tests":
        Path(tests).touch()
    write_summary(report, target, tests)
    assert omega_reports.survivors(REPORT) == []
    assert repair({"report": REPORT}) == {"target": target}


@pytest.mark.parametrize("selected", ["engine", TARGET, "tests", TESTS])
def test_trusted_names_cannot_redirect_through_symlinks(report: Path, selected: str) -> None:
    Path("engine").mkdir()
    Path(TARGET).touch()
    Path("tests").mkdir()
    Path(TESTS).touch()
    write_summary(report, TARGET, TESTS)
    path = Path(selected)
    destination = path.rename("other")
    path.symlink_to(destination.absolute())
    with pytest.raises(ValueError, match="unavailable or excluded"):
        omega_reports.checked_report(REPORT)


def test_directory_disguised_as_approved_test_file_is_not_a_suite(report: Path) -> None:
    Path("engine").mkdir()
    Path(TARGET).touch()
    Path(TESTS).mkdir(parents=True)
    write_summary(report, TARGET, TESTS)
    with pytest.raises(ValueError, match="invalid report test selection"):
        omega_reports.checked_report(REPORT)
