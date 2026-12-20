import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from engine.executor import WORKER_FLAG
from engine.policies import ExecutionPolicy
from engine.runner import main, run
from engine.scoring import Classification

TARGET = Path("shop.py")
TESTS = Path("test_shop.py")
ARGS = ["--target", str(TARGET), "--tests", str(TESTS), "--retries", "0"]


@pytest.fixture
def shop(tmp_path: Path) -> Path:
    (tmp_path / TARGET).write_text("""
def discount(n):
    if n < 0:
        raise ValueError('negative')
    return n >= 10

def untested(name):
    return name == 'private-literal'
""")
    (tmp_path / TESTS).write_text("""
from shop import discount

def test_boundary():
    assert discount(0) is False
    assert discount(10) is True
""")
    return tmp_path


def test_real_mutations_and_private_reports(shop: Path) -> None:
    before = (shop / TARGET).read_bytes()
    policy = ExecutionPolicy(max_retries=0, batch_size=1)
    report = run(shop, TARGET, TESTS, policy=policy)
    assert (shop / TARGET).read_bytes() == before
    assert report.status == "COMPLETED"
    folder = shop / report.directory
    assert {path.name for path in folder.iterdir()} == {
        "summary.json",
        "mutations.json",
        "events.jsonl",
        "report.md",
    }
    summary = json.loads((folder / "summary.json").read_text())
    assert summary["baseline_status"] == "PASSED"
    assert summary["baseline_attempts"][0]["evidence"]["target_imported"]
    assert summary["discovered"] == summary["executed"] == 3
    assert summary["detected"] == summary["survived"] == summary["inconclusive"] == 1
    assert summary["score"] == 50
    edits = json.loads((folder / "mutations.json").read_text())
    assert [e["classification"] for e in edits] == ["INCONCLUSIVE", "DETECTED", "SURVIVED"]
    assert edits[1]["attempts"][0]["evidence"]["failed_assertions"] == [
        "test_shop.py::test_boundary"
    ]
    events = [json.loads(row) for row in (folder / "events.jsonl").read_text().splitlines()]
    assert [e["action"] for e in events] == ["baseline", "discover", *(["mutation"] * 3), "finish"]
    assert [event["mutation_id"] for event in events[2:5]] == [m["mutation_id"] for m in edits]
    for event in events:
        assert datetime.fromisoformat(event["timestamp"]).tzinfo == UTC
        assert event["run_id"] == report.run_id
        assert event["outcome"] and event["duration_seconds"] >= 0
    assert "50.00%" in (folder / "report.md").read_text()
    assert all("private-literal" not in path.read_text() for path in folder.iterdir())


def test_invalid_baseline_stops_before_discovery(shop: Path) -> None:
    (shop / TESTS).write_text("import shop\ndef test_bad(): assert False")
    report = run(shop, TARGET, TESTS)
    assert report.status == Classification.BASELINE_FAILED
    assert report.discovered == 0 and not report.trials
    assert report.summary()["score"] is None
    assert (shop / report.directory / "report.md").exists()
    assert [event["action"] for event in report.events] == ["baseline", "finish"]


def test_cli_limits_work_not_discovery(
    shop: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.chdir(shop)
    assert main([*ARGS, "--max-mutants", "1"]) == 0
    output = capsys.readouterr().out
    assert "N/A" in output and "runs/" in output
    (folder,) = (shop / "runs").iterdir()
    summary = json.loads((folder / "summary.json").read_text())
    assert summary["executed"] == 1 and summary["discovered"] == 3


def test_spent_budget_does_not_start_or_invent_trials(shop: Path) -> None:
    report = run(shop, TARGET, TESTS, budget_seconds=1e-12)
    assert report.status == "BUDGET_EXHAUSTED"
    assert not report.baseline and not report.trials
    assert report.baseline_status == "NOT_RUN"


def test_cli_rejects_recursive_invocation(shop: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(shop)
    monkeypatch.setenv(WORKER_FLAG, "1")
    with pytest.raises(SystemExit, match="2"):
        main(ARGS)
    assert not (shop / "runs").exists()


@pytest.mark.parametrize(
    "flag,value", [("--budget", "inf"), ("--max-mutants", "0"), ("--timeout", "-1")]
)
def test_invalid_limits_fail_before_copying(flag: str, value: str) -> None:
    with pytest.raises(SystemExit, match="2"):
        main([*ARGS, flag, value])
