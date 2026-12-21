#!/usr/bin/env python3
"""Regression tests for scripts/check_event_topic_arity.py (issue #2331)."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check_event_topic_arity as chk  # noqa: E402


def publish(topics: str, data: str) -> str:
    return f"    env.events().publish(\n        {topics},\n        {data},\n    );\n"


POOL = '(symbol_short!("pool"), symbol_short!("created"))'


class CheckEventTopicArityTests(unittest.TestCase):
    def conflicts(self, files: dict[str, str]) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, body in files.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(body, encoding="utf-8")
            return chk.find_conflicts([root])

    def test_same_topic_with_same_arity_passes(self) -> None:
        self.assertEqual(
            self.conflicts({"a.rs": publish(POOL, "(id, token)"), "b.rs": publish(POOL, "(id2, other)")}),
            {},
        )

    def test_same_topic_with_different_arity_fails(self) -> None:
        found = self.conflicts({"a.rs": publish(POOL, "(id, n, total)"), "b.rs": publish(POOL, "(id, token)")})
        self.assertEqual(set(found), {("pool", "created")})
        self.assertEqual(sorted(found[("pool", "created")]), [2, 3])

    def test_conflict_within_one_file_fails(self) -> None:
        topics = '(symbol_short!("wq"), symbol_short!("processed"))'
        found = self.conflicts({"vouch.rs": publish(topics, "(a, b, c)") + publish(topics, "(a, b)")})
        self.assertEqual(set(found), {("wq", "processed")})

    def test_different_topics_do_not_conflict(self) -> None:
        other = '(symbol_short!("loanpool"), symbol_short!("created"))'
        self.assertEqual(self.conflicts({"a.rs": publish(POOL, "(a, b, c)") + publish(other, "(a, b)")}), {})

    def test_symbol_new_and_symbol_short_share_a_key(self) -> None:
        long_form = '(Symbol::new(&env, "pool"), Symbol::new(&env, "created"))'
        found = self.conflicts({"a.rs": publish(POOL, "(a, b)") + publish(long_form, "(a, b, c)")})
        self.assertEqual(set(found), {("pool", "created")})

    def test_nested_tuples_and_calls_count_as_one_field(self) -> None:
        data = "((a, b), foo(c, d), [e, f], Thing { g, h })"
        self.assertEqual(
            self.conflicts({"a.rs": publish(POOL, data) + publish(POOL, "(w, x, y, z)")}),
            {},
        )

    def test_single_value_and_one_tuple_have_arity_one(self) -> None:
        self.assertEqual(chk.data_arity("amount"), 1)
        self.assertEqual(chk.data_arity("(amount,)"), 1)
        self.assertEqual(chk.data_arity("(amount)"), 1)
        self.assertEqual(chk.data_arity("(a, b,)"), 2)

    def test_runtime_topics_are_skipped(self) -> None:
        dynamic = '(symbol_short!("pool"), action)'
        self.assertEqual(self.conflicts({"a.rs": publish(dynamic, "(a, b)") + publish(dynamic, "(a,)")}), {})

    def test_test_files_and_comments_are_ignored(self) -> None:
        files = {
            "a.rs": publish(POOL, "(a, b)") + "// " + publish(POOL, "(a, b, c)").replace("\n", " ") + "\n",
            "a_test.rs": publish(POOL, "(a, b, c)"),
            "tests/helpers.rs": publish(POOL, "(a,)"),
        }
        self.assertEqual(self.conflicts(files), {})

    def test_strings_with_commas_and_parens_do_not_split_fields(self) -> None:
        self.assertEqual(chk.data_arity('(id, String::from_str(&env, "a, (b"), x)'), 3)

    def test_repository_sources_pass(self) -> None:
        self.assertEqual(chk.main([]), 0)


if __name__ == "__main__":
    unittest.main()
