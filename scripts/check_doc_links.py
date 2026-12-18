#!/usr/bin/env python3
"""Fail when a relative Markdown link in docs/ or a top-level *.md file does not resolve.

Checks inline links and images of the form [text](target) and ![alt](target).
Relative targets are resolved from the directory of the Markdown file that
contains them; root-anchored targets (starting with "/") resolve from the
repository root. External URLs, mailto links and pure in-page anchors are
skipped. Fragments (#section) and query strings are stripped before the
filesystem check. Stdlib only; run from repo-guards.yml.
"""

import re
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent

# [text](target) or ![alt](target); target ends at the first unescaped ')' or
# at whitespace (which would start an optional link title).
LINK = re.compile(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
FENCE = re.compile(r"^\s*(```|~~~)")
EXTERNAL = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)")


def markdown_files():
    files = sorted((ROOT / "docs").rglob("*.md"))
    files += sorted(ROOT.glob("*.md"))
    return files


def links_in(path):
    """Yield (line_number, target) for every link outside fenced code blocks."""
    in_fence = False
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if FENCE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for match in LINK.finditer(line):
            yield number, match.group(1)


def broken_links():
    problems = []
    for path in markdown_files():
        for number, target in links_in(path):
            if not target or target.startswith("#") or EXTERNAL.match(target):
                continue
            file_part = unquote(target.split("#", 1)[0].split("?", 1)[0])
            if not file_part:
                continue
            base = ROOT if file_part.startswith("/") else path.parent
            resolved = (base / file_part.lstrip("/")).resolve()
            if not resolved.exists():
                problems.append((path.relative_to(ROOT).as_posix(), number, target))
    return problems


def main():
    problems = broken_links()
    for source, number, target in problems:
        print(f"{source}:{number}: broken relative link -> {target}", file=sys.stderr)
    if problems:
        print(f"\n{len(problems)} broken relative link(s) found.", file=sys.stderr)
        return 1
    print(f"All relative Markdown links in {len(markdown_files())} files resolve.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
