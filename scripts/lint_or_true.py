#!/usr/bin/env python3
"""Flag '|| true' in workflows and scripts outside the reviewed allowlist (issue #2315).

'|| true' turns a failing command into a success, so a verification step can pass
silently. Each accepted occurrence must be listed in scripts/or_true_allowlist.json
as 'cleanup' or 'optional'. Verification steps must handle failure explicitly.
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ALLOWLIST = ROOT / "scripts" / "or_true_allowlist.json"
ALLOWED_CATEGORIES = {"cleanup", "optional"}
PATTERN = re.compile(r"\|\|\s*true\b")


def targets():
    yield from sorted((ROOT / ".github" / "workflows").glob("*.yml"))
    yield from sorted((ROOT / "scripts").rglob("*.sh"))


def main() -> int:
    errors = []
    data = json.loads(ALLOWLIST.read_text(encoding="utf-8"))
    entries = data["entries"]
    for e in entries:
        if e["category"] not in ALLOWED_CATEGORIES:
            errors.append(f"allowlist entry must be cleanup or optional, not {e['category']!r}: {e['file']}: {e['line']}")
    allowed = {(e["file"], e["line"]) for e in entries}
    used = set()

    for path in targets():
        rel = path.relative_to(ROOT).as_posix()
        for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = raw.strip()
            if code.startswith("#") or not PATTERN.search(code):
                continue
            key = (rel, code)
            if key in allowed:
                used.add(key)
                continue
            errors.append(f"{rel}:{lineno}: '|| true' is not allowlisted: {code}")

    for file, line in sorted(allowed - used):
        errors.append(f"stale allowlist entry (no longer in file): {file}: {line}")

    if errors:
        print("'|| true' check failed:", file=sys.stderr)
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"OK: {len(used)} allowlisted '|| true' occurrence(s); none outside the allowlist.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
