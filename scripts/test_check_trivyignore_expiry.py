#!/usr/bin/env python3
"""Regression tests for scripts/check_trivyignore_expiry.py (issue #2320)."""

from __future__ import annotations

import datetime
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check_trivyignore_expiry as chk  # noqa: E402

TODAY = datetime.date(2026, 12, 18)


class CheckTrivyIgnoreTests(unittest.TestCase):
    def check(self, text: str) -> list[str]:
        return chk.check(text.split("\n"), TODAY)

    def test_empty_file_passes(self) -> None:
        self.assertEqual(self.check(""), [])

    def test_comment_only_file_passes(self) -> None:
        self.assertEqual(self.check("# header\n# Last reviewed: 2026-12-18\n\n"), [])

    def test_entry_with_future_expiry_passes(self) -> None:
        self.assertEqual(self.check("CVE-2025-1234 exp:2027-01-31  # accepted risk\n"), [])

    def test_entry_expiring_today_still_passes(self) -> None:
        self.assertEqual(self.check("CVE-2025-1234 exp:2026-12-18\n"), [])

    def test_entry_past_expiry_fails(self) -> None:
        problems = self.check("CVE-2024-1234 exp:2024-12-31  # old\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("CVE-2024-1234 expired on 2024-12-31", problems[0])

    def test_entry_without_expiry_fails(self) -> None:
        problems = self.check("CVE-2025-1234  # no expiry\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("no exp:YYYY-MM-DD expiry date", problems[0])

    def test_invalid_expiry_date_fails(self) -> None:
        problems = self.check("CVE-2025-1234 exp:2026-13-45\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("invalid expiry date", problems[0])

    def test_malformed_entry_fails(self) -> None:
        problems = self.check("not-a-cve exp:2030-01-01\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("malformed entry", problems[0])

    def test_ghsa_identifier_is_accepted(self) -> None:
        self.assertEqual(self.check("GHSA-abcd-efgh-ijkl exp:2030-01-01\n"), [])

    def test_commented_out_examples_are_ignored(self) -> None:
        text = "# CVE-2021-1234 - expires 2020-01-01\n"
        self.assertEqual(self.check(text), [])

    def test_all_problems_are_reported(self) -> None:
        text = "CVE-2024-1111 exp:2024-01-01\nCVE-2025-2222\n"
        self.assertEqual(len(self.check(text)), 2)

    def test_main_passes_on_repo_file_shape(self) -> None:
        with tempfile.NamedTemporaryFile("w", suffix=".trivyignore", delete=False) as f:
            f.write("# only comments\nCVE-2025-1234 exp:2030-01-01\n")
            path = f.name
        try:
            self.assertEqual(chk.main(["x", path, "--today", "2026-12-18"]), 0)
        finally:
            os.unlink(path)

    def test_main_fails_on_expired_entry(self) -> None:
        with tempfile.NamedTemporaryFile("w", suffix=".trivyignore", delete=False) as f:
            f.write("CVE-2024-1234 exp:2024-12-31\n")
            path = f.name
        try:
            self.assertEqual(chk.main(["x", path, "--today", "2026-12-18"]), 1)
        finally:
            os.unlink(path)

    def test_main_fails_when_file_missing(self) -> None:
        self.assertEqual(chk.main(["x", "/nonexistent/.trivyignore"]), 1)

    def test_repository_trivyignore_passes(self) -> None:
        repo_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".trivyignore")
        self.assertEqual(chk.main(["x", repo_file, "--today", "2026-12-18"]), 0)


if __name__ == "__main__":
    unittest.main()
