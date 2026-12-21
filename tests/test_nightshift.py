import json
from pathlib import Path

import pytest

from engine.runner import run
from integrations.nightshift import audit, source_id

REPORT = "f" * 32


@pytest.fixture
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> str:
    monkeypatch.chdir(tmp_path)
    Path("engine").mkdir()
    Path("engine/__init__.py").touch()
    Path("engine/isolation.py").write_text("def available(n):\n    return n < 2\n")
    Path("tests").mkdir()
    Path("tests/test_isolation.py").write_text(
        "from engine.isolation import available\ndef test_ok(): assert available(1)\n"
    )
    return source_id()


def test_reserved_report_recovered_after_publication_before_checkpoint(
    checkout: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    receipt = audit("isolation", REPORT, checkout)
    assert receipt["status"] == "COMPLETED"
    assert receipt["survived"] == 1
    monkeypatch.setattr("integrations.nightshift.run", lambda *a, **kw: pytest.fail("repeated"))
    assert audit("isolation", REPORT, checkout) == receipt
    assert audit("isolation", REPORT, checkout, replay=True) == receipt
    summary = Path("runs", REPORT, "summary.json")
    data = json.loads(summary.read_bytes())
    data["target"] = "../other.py"
    summary.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="identity"):
        audit("isolation", REPORT, checkout)


def test_replay_does_not_create_missing_evidence_or_run_modified_source(checkout: str) -> None:
    with pytest.raises(ValueError, match="invalid report"):
        audit("isolation", REPORT, checkout, replay=True)
    Path("tests/new.py").touch()
    with pytest.raises(ValueError, match="source changed"):
        audit("isolation", REPORT, checkout)
    assert not Path("runs", REPORT).exists()


def test_failed_baseline_is_not_a_reviewable_observation(checkout: str) -> None:
    Path("tests/test_isolation.py").write_text(
        "import engine.isolation\ndef test_bad(): assert False\n"
    )
    receipt = audit("isolation", REPORT, source_id())
    assert receipt["status"] == "BASELINE_FAILED"
    assert receipt["baseline"] == "ASSERTION_FAILED"
    assert not receipt["trials"]


def test_audit_refuses_unsafe_paths_and_non_catalog_targets(checkout: str) -> None:
    with pytest.raises(ValueError, match="reservation"):
        audit("engine/isolation.py", REPORT, checkout)
    with pytest.raises(ValueError, match="reservation"):
        audit("isolation", "../other", checkout)
    with pytest.raises(ValueError, match="report ID"):
        run(Path.cwd(), Path("engine/isolation.py"), Path("tests"), run_id="../other")
    Path("runs").symlink_to(Path("tests"))
    with pytest.raises(ValueError, match="report root"):
        audit("isolation", REPORT, checkout)
