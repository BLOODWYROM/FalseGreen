"""Discover comparison edits with AST semantics and exact token locations."""

import ast
import hashlib
import io
import tokenize
from dataclasses import dataclass
from pathlib import Path

_REPLACEMENTS = {"<": "<=", "<=": "<", ">": ">=", ">=": ">", "==": "!=", "!=": "=="}


@dataclass(frozen=True)
class Mutation:
    mutation_id: str
    path: str
    function: str
    line: int
    column: int
    original_operator: str
    replacement_operator: str
    original_expression: str
    modified_expression: str

    def apply(self, source: str) -> str:
        """Return a new string, rejecting stale metadata. Never write the source file."""
        if self.mutation_id != _identity(_snapshot_id(self.path, source), self.line, self.column):
            raise ValueError("mutation does not match source snapshot")
        lines = io.StringIO(source).readlines()
        row = lines[self.line - 1]
        start = self.column - 1
        lines[self.line - 1] = _replace(row, start, self.original_operator)
        return "".join(lines)


def _snapshot_id(path: str, source: str) -> str:
    return hashlib.sha256(f"{path}\0{source}".encode()).hexdigest()


def _identity(snapshot_id: str, line: int, column: int) -> str:
    return hashlib.sha256(f"{snapshot_id}:{line}:{column}".encode()).hexdigest()[:20]


def _replace(text: str, start: int, operator: str) -> str:
    return text[:start] + _REPLACEMENTS[operator] + text[start + len(operator) :]


def discover(path: Path, source: str) -> list[Mutation]:
    """Locate each eligible link, including chained, nested and multiline comparisons."""
    if path.is_absolute() or ".." in path.parts or path.suffix != ".py":
        raise ValueError("expected a project-relative Python file")
    snapshot_id = _snapshot_id(path.as_posix(), source)
    tree = ast.parse(source, filename=str(path))
    lines = io.StringIO(source).readlines()
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))

    def position(line: int, byte: int) -> int:
        # AST columns are UTF-8 bytes, tokenize columns are characters.
        return offsets[line - 1] + len(lines[line - 1].encode()[:byte].decode())

    tokens = tokenize.generate_tokens(io.StringIO(source).readline)
    operators = {
        offsets[token.start[0] - 1] + token.start[1]: token
        for token in tokens
        if token.type == tokenize.OP and token.string in _REPLACEMENTS
    }
    edits: list[Mutation] = []

    def visit(node: ast.AST, scope: tuple[str, ...]) -> None:
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            scope = (*scope, node.name)
        if isinstance(node, ast.Compare):
            start = position(node.lineno, node.col_offset)
            expression = source[start : position(node.end_lineno, node.end_col_offset)]
            left = node.left
            for right in node.comparators:
                gap_start = position(left.end_lineno, left.end_col_offset)
                gap_end = position(right.lineno, right.col_offset)
                for index in range(gap_start, gap_end):
                    if index not in operators:
                        continue
                    token = operators[index]
                    line, col = token.start
                    edits.append(
                        Mutation(
                            _identity(snapshot_id, line, col + 1),
                            path.as_posix(),
                            ".".join(scope) or "<module>",
                            line,
                            col + 1,
                            token.string,
                            _REPLACEMENTS[token.string],
                            expression,
                            _replace(expression, index - start, token.string),
                        )
                    )
                    break
                left = right
        for child in ast.iter_child_nodes(node):
            visit(child, scope)

    visit(tree, ())
    return sorted(edits, key=lambda edit: (edit.line, edit.column))
