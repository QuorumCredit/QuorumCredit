#!/usr/bin/env python3
"""Fail when a shell script in scripts/ runs curl without a timeout (issue #2312).

Every curl invocation must carry the shared CURL_OPTS array (which sets
--connect-timeout and --max-time), or pass --max-time explicitly on the same line.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent
EXEMPT = {ROOT / "lib" / "curl-opts.sh"}
# A curl command: curl at the start of a command position, followed by whitespace.
CURL_CALL = re.compile(r"(?:^|[\s;&|(`]|\$\()curl\s")
NOT_A_CALL = re.compile(r"command -v|for \w+ in|which ")


def main() -> int:
    failures = []
    for path in sorted(ROOT.rglob("*.sh")):
        if path in EXEMPT:
            continue
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.strip()
            if code.startswith("#") or NOT_A_CALL.search(code):
                continue
            if CURL_CALL.search(code) and "CURL_OPTS" not in code and "--max-time" not in code:
                failures.append(f"{path.relative_to(ROOT.parent)}:{lineno}: {code}")
    if failures:
        print("curl call without a timeout (use \"${CURL_OPTS[@]}\" from scripts/lib/curl-opts.sh):", file=sys.stderr)
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("All curl calls in scripts/ set a timeout.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
