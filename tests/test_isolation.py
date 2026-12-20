from pathlib import Path

import pytest

from engine.isolation import experiment, snapshot, validate_selection
from engine.mutations import discover

TARGET = Path("demo.py")
TESTS = Path("tests")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    (tmp_path / TARGET).write_text("ok = 1 < 2\n")
    (tmp_path / TESTS).mkdir()
    (tmp_path / TESTS / "test_demo.py").write_text("import demo\n")
    return tmp_path


def test_each_copy_is_disposable_and_never_writes_original(project: Path) -> None:
    original = (project / TARGET).read_text()
    (edit,) = discover(TARGET, original)
    with snapshot(project, TARGET, TESTS) as source:
        with experiment(source, edit) as copy:
            assert (copy / TARGET).read_text() == "ok = 1 <= 2\n"
            (copy / TESTS / "test_demo.py").unlink()
            assert (project / TARGET).read_text() == original
        assert not copy.exists()
        with experiment(source, None) as clean:
            assert (clean / TARGET).read_text() == original
            assert (clean / TESTS / "test_demo.py").exists()
    assert not source.exists()
    assert (project / TARGET).read_text() == original


def test_excludes_dependencies_secrets_links_and_previous_runs(project: Path) -> None:
    for name in [".git", ".venv", "runs", "node_modules", "__pycache__", "credentials"]:
        (project / name).mkdir()
        (project / name / "example.py").touch()
    for name in [
        ".env",
        "secret.py",
        "credentials.json",
        "private.key",
        "old.pyc",
        "config.py",
        "private_config.py",
        "settings.py",
    ]:
        (project / name).touch()
    (project / "link.py").symlink_to(project / TARGET)
    with snapshot(project, TARGET, TESTS) as source:
        assert {entry.name for entry in source.iterdir()} == {"demo.py", "tests"}
    with pytest.raises(ValueError):
        validate_selection(project, Path("link.py"), TESTS)


@pytest.mark.parametrize("path", ["../else.py", "/tmp/demo.py", "missing.py", ".git", "--help"])
def test_unauthorized_selection_rejected(project: Path, path: str) -> None:
    with pytest.raises(ValueError):
        validate_selection(project, Path(path), TESTS)
