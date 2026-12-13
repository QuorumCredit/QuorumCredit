#!/usr/bin/env python3
"""Check local Markdown links in the supplied files (external URLs are skipped)."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK_RE = re.compile(r"!??\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
REFERENCE_RE = re.compile(r"^\s*\[[^\]]+\]:\s*<?([^\s>]+)>?", re.MULTILINE)


def strip_code_fences(text: str) -> str:
    return re.sub(r"^\s*\x60{3,}.*?^\s*\x60{3,}[^\n]*$", "", text, flags=re.MULTILINE | re.DOTALL)


def main() -> int:
    files = [Path(arg) for arg in sys.argv[1:]]
    if not files:
        print("Usage: check_markdown_links.py FILE [FILE ...]", file=sys.stderr)
        return 2

    failures: list[str] = []
    for source in files:
        if not source.is_file():
            failures.append(f"{source}: file does not exist")
            continue
        text = strip_code_fences(source.read_text(encoding="utf-8"))
        targets = [m.group(1) or m.group(2) for m in LINK_RE.finditer(text)]
        targets.extend(REFERENCE_RE.findall(text))
        for raw in targets:
            target = unquote(raw).strip()
            if not target or target.startswith("#"):
                continue
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc:
                continue
            path = parsed.path
            if not path:
                continue
            resolved = (source.parent / path).resolve()
            if not resolved.exists():
                failures.append(f"{source}: broken link: {raw}")

    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print(f"Checked local Markdown links in {len(files)} file(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
