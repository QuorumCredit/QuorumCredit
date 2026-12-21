#!/usr/bin/env python3
"""Regression tests for scripts/check_datakey_storage_consistency.py (issue #2336)."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check_datakey_storage_consistency as chk  # noqa: E402


class CheckDataKeyStorageConsistencyTests(unittest.TestCase):
    def analyze(self, files: dict[str, str]) -> dict[str, dict[str, list[str]]]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "src"
            src.mkdir()
            for name, content in files.items():
                path = src / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            return chk.find_split_keys(chk.collect_accesses(src))

    def test_same_storage_type_passes(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Foo);\n"
                    "    env.storage().persistent().set(&DataKey::Foo, &1u32);\n"
                    "}\n"
                )
            }
        )
        self.assertEqual(splits, {})

    def test_split_between_instance_and_persistent_is_reported(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Foo);\n"
                    "}\n"
                ),
                "b.rs": (
                    "fn b(env: &Env) {\n"
                    "    env.storage().instance().set(&DataKey::Foo, &1u32);\n"
                    "}\n"
                ),
            }
        )
        self.assertIn("Foo", splits)
        self.assertEqual(splits["Foo"]["persistent"], ["src/a.rs:2"])
        self.assertEqual(splits["Foo"]["instance"], ["src/b.rs:2"])

    def test_test_files_and_cfg_test_blocks_are_ignored(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Foo);\n"
                    "}\n"
                    "#[cfg(test)]\n"
                    "mod tests {\n"
                    "    fn t(env: &Env) {\n"
                    "        env.storage().instance().set(&DataKey::Foo, &1u32);\n"
                    "    }\n"
                    "}\n"
                ),
                "a_test.rs": (
                    "fn t(env: &Env) {\n"
                    "    env.storage().instance().set(&DataKey::Foo, &1u32);\n"
                    "}\n"
                ),
            }
        )
        self.assertEqual(splits, {})

    def test_comments_are_ignored(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "// env.storage().instance().get(&DataKey::Foo)\n"
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Foo);\n"
                    "}\n"
                )
            }
        )
        self.assertEqual(splits, {})

    def test_legacy_migration_marker_is_ignored(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Foo);\n"
                    "    let _ = env.storage().instance().get(&DataKey::Foo);"
                    " // storage-consistency: legacy-migration\n"
                    "}\n"
                )
            }
        )
        self.assertEqual(splits, {})

    def test_custom_variant_is_ignored(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let _ = env.storage().persistent().get(&DataKey::Custom(k1));\n"
                    "    let _ = env.storage().instance().get(&DataKey::Custom(k2));\n"
                    "}\n"
                )
            }
        )
        self.assertEqual(splits, {})

    def test_key_alias_storage_uses_are_attributed(self) -> None:
        splits = self.analyze(
            {
                "a.rs": (
                    "fn a(env: &Env) {\n"
                    "    let key = DataKey::Foo;\n"
                    "    let _ = env.storage().persistent().get(&key);\n"
                    "}\n"
                ),
                "b.rs": (
                    "fn b(env: &Env) {\n"
                    "    let key = DataKey::Foo;\n"
                    "    env.storage().instance().set(&key, &1u32);\n"
                    "}\n"
                ),
            }
        )
        self.assertIn("Foo", splits)
        self.assertEqual(splits["Foo"]["persistent"], ["src/a.rs:3"])
        self.assertEqual(splits["Foo"]["instance"], ["src/b.rs:3"])


if __name__ == "__main__":
    unittest.main()
