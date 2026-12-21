#!/usr/bin/env python3
"""Fail if any .trivyignore entry has no expiry date or is past its expiry (issue #2320).

Entry format, one exception per line; `#` starts a comment:

    CVE-YYYY-NNNNN exp:YYYY-MM-DD  # justification

An entry is expired once the run date is AFTER its `exp:` date, so an entry
still expires on its own date. Blank lines and comment-only lines are ignored.
Every entry must have an `exp:` date; an entry without one is an error.

Run from the repository root:

    python3 scripts/check_trivyignore_expiry.py [path/to/.trivyignore] [--today YYYY-MM-DD]
"""

import argparse
import datetime
import re
import sys

DEFAULT_PATH = ".trivyignore"

# Vulnerability ids Trivy accepts in .trivyignore (CVE and GitHub advisories).
ENTRY_RE = re.compile(
    r"^(?P<id>CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})"
    r"(?:\s+exp:(?P<exp>\S+))?$"
)


def parse_entries(lines):
    """Return (entries, errors). Each entry is (lineno, vuln_id, expiry_str_or_None)."""
    entries = []
    errors = []
    for lineno, raw in enumerate(lines, start=1):
        content = raw.split("#", 1)[0].strip()
        if not content:
            continue
        match = ENTRY_RE.match(content)
        if not match:
            errors.append(f"line {lineno}: malformed entry {content!r}")
            continue
        entries.append((lineno, match.group("id"), match.group("exp")))
    return entries, errors


def check(lines, today):
    """Return a list of human-readable problems; empty means the file passes."""
    entries, problems = parse_entries(lines)
    for lineno, vuln_id, expiry in entries:
        if expiry is None:
            problems.append(f"line {lineno}: {vuln_id} has no exp:YYYY-MM-DD expiry date")
            continue
        try:
            expires = datetime.date.fromisoformat(expiry)
        except ValueError:
            problems.append(f"line {lineno}: {vuln_id} has an invalid expiry date {expiry!r}")
            continue
        if today > expires:
            problems.append(
                f"line {lineno}: {vuln_id} expired on {expires.isoformat()} "
                f"(run date {today.isoformat()}); renew with a new justification or remove it"
            )
    return problems


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("path", nargs="?", default=DEFAULT_PATH)
    parser.add_argument(
        "--today",
        default=None,
        help="run date as YYYY-MM-DD (defaults to the current UTC date)",
    )
    args = parser.parse_args(argv[1:])

    today = (
        datetime.date.fromisoformat(args.today)
        if args.today
        else datetime.datetime.now(datetime.timezone.utc).date()
    )

    try:
        with open(args.path, encoding="utf-8") as f:
            lines = f.read().split("\n")
    except OSError as exc:
        print(f"FAIL: cannot read {args.path}: {exc}")
        return 1

    problems = check(lines, today)
    if not problems:
        entries, _ = parse_entries(lines)
        print(f"OK: {len(entries)} active entr{'y' if len(entries) == 1 else 'ies'} in {args.path}, none expired")
        return 0

    for problem in problems:
        print(f"{args.path}: {problem}")
    print(f"FAIL: {len(problems)} problem(s) in {args.path}")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
