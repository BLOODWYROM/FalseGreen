import ast
from pathlib import Path

import pytest

from engine.mutations import discover

MODULE = Path("shop/prices.py")


@pytest.mark.parametrize(
    "before,after", [("<", "<="), ("<=", "<"), (">", ">="), (">=", ">"), ("==", "!="), ("!=", "==")]
)
def test_single_operator_replacement(before: str, after: str) -> None:
    source = f"class Shop:\n    async def sale(self, n):\n        return n {before} 3  # {before}\n"
    (edit,) = discover(MODULE, source)
    assert edit.function == "Shop.sale"
    assert edit.path == "shop/prices.py"
    assert (edit.line, edit.column) == (3, 18)
    assert (edit.original_operator, edit.replacement_operator) == (before, after)
    assert edit.original_expression == f"n {before} 3"
    assert edit.modified_expression == f"n {after} 3"
    assert edit.apply(source) == source.replace(f"n {before} 3", f"n {after} 3")


def test_chains_and_nested_comparisons_each_get_exactly_one_edit() -> None:
    source = "rés = ((a < b) == (c >= d) != e)\r\n"
    edits = discover(MODULE, source)
    assert [e.original_operator for e in edits] == ["<", "==", ">=", "!="]
    assert len({e.mutation_id for e in edits}) == 4
    for edit in edits:
        mutated = edit.apply(source)
        assert mutated == source.replace(edit.original_operator, edit.replacement_operator, 1)
        ast.parse(mutated)


def test_multiline_comparison_ignores_operators_in_comments_and_strings() -> None:
    source = "def f(x):\n    return ((x)  # >\n            < '<' and x is not None and x in [])\n"
    (edit,) = discover(MODULE, source)
    assert edit.apply(source) == source.replace("< '<'", "<= '<'")
    assert (edit.line, edit.column) == (3, 13)


def test_id_is_repeatable_but_bound_to_path_and_snapshot() -> None:
    source = "x = a < b"
    (first,) = discover(MODULE, source)
    assert first == discover(MODULE, source)[0]
    assert first.mutation_id != discover(Path("other.py"), source)[0].mutation_id
    with pytest.raises(ValueError, match="snapshot"):
        first.apply(source + "\n")


def test_no_eligible_comparison() -> None:
    assert discover(MODULE, "text = 'x >= y'\nvalue = x is y or a not in b") == []
