"""Snapshot trusted Python sources; keep edits and pytest side effects disposable."""

import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from engine.mutations import Mutation

_EXCLUDED = {
    "venv",
    "env",
    "node_modules",
    "runs",
    "reports",
    "__pycache__",
    "build",
    "dist",
    "htmlcov",
    "coverage",
    "private",
    "cache",
    "config",
    "config.py",
    "settings.py",
    "local_settings.py",
}
_PRIVATE = (
    "credential",
    "secret",
    "checkpoint",
    "private_",
    "service_account",
    "password",
    "api_key",
)


def _excluded(directory: str, names: list[str]) -> set[str]:
    ignored = set()
    for name in names:
        path = Path(directory, name)
        lower = name.lower()
        if (
            name.startswith(".")
            or lower in _EXCLUDED
            or any(word in lower for word in _PRIVATE)
            or path.is_symlink()
            or (not path.is_dir() and (not path.is_file() or path.suffix != ".py"))
        ):
            ignored.add(name)
    return ignored


def validate_selection(root: Path, target: Path, tests: Path) -> None:
    """Reject traversal, indirect selections, opaque paths and pytest option injection."""
    for path in (target, tests):
        if path.is_absolute() or ".." in path.parts or not path.parts:
            raise ValueError("select a project-relative module and test file or directory")
        parent = root
        for part in path.parts:
            if part.startswith(("-", "@")) or "::" in part or _excluded(str(parent), [part]):
                raise ValueError("selected path is unavailable or excluded")
            parent /= part
    if not (root / target).is_file() or target.suffix != ".py":
        raise ValueError("target must be a Python source file")
    if tests == target or (not (root / tests).is_dir() and tests.suffix != ".py"):
        raise ValueError("select a distinct test file or suite directory")


@contextmanager
def snapshot(root: Path, target: Path, tests: Path) -> Iterator[Path]:
    validate_selection(root, target, tests)
    with TemporaryDirectory(prefix="falsegreen-source-") as tmp:
        source = Path(tmp) / "source"
        if source.resolve().is_relative_to(root.resolve()):
            raise ValueError("temporary directory must be outside the project")
        shutil.copytree(root, source, ignore=_excluded, copy_function=shutil.copyfile)
        yield source


@contextmanager
def experiment(source: Path, mutation: Mutation | None) -> Iterator[Path]:
    """Always start from pristine bytes, including on retries."""
    with TemporaryDirectory(prefix="falsegreen-attempt-") as tmp:
        project = Path(tmp) / "project"
        shutil.copytree(source, project, ignore=_excluded, copy_function=shutil.copyfile)
        if mutation is not None:
            target = project / mutation.path
            if not target.resolve().is_relative_to(project.resolve()):
                raise ValueError("mutation escaped the isolated project")
            original = target.read_bytes().decode("utf-8-sig")
            target.write_bytes(mutation.apply(original).encode("utf-8"))
        yield project
