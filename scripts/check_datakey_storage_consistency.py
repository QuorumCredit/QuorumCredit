#!/usr/bin/env python3
"""Fail when a `DataKey` variant is used with both instance and persistent storage.

Soroban keeps instance and persistent storage in separate namespaces, so reading a
key from the wrong namespace silently returns `None` (or a default) instead of the
value written by another module. Issue #2336 fixed this for shared bridge/multitoken
keys; this guard prevents new split-storage keys from being introduced.

Production source files under `src/` are scanned. Test files and `#[cfg(test)]`
items are skipped, and legacy migration helpers mark their intentional instance-
storage access with `// storage-consistency: legacy-migration` on the same or an
adjacent line. `DataKey::Custom` is skipped because its key identity is the
payload symbol, not the `DataKey` variant alone.

Run from the repository root:

    python3 scripts/check_datakey_storage_consistency.py
"""

from __future__ import annotations

import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"

# Pre-existing storage splits outside the scope of #2336. Remove an entry once it
# is migrated; new split keys must never be added here.
KNOWN_SPLIT_KEYS: set[str] = {
    "MaxVouchersPerBorrower",
    "SlashTreasury",
    "YieldReserve",
    "ZkProofRecord",
}

DATA_KEY_RE = re.compile(r"\bDataKey\s*::\s*([A-Za-z0-9_]+)")
STORAGE_RE = re.compile(r"\.\s*(instance|persistent)\s*\(\s*\)")
CFG_TEST_RE = re.compile(r"#\s*\[\s*cfg\s*\([^]]*\btest\b[^]]*\)\s*\]")
DELIMITERS = ";{}"


def mask_source(text: str) -> str:
    """Blank comments and string/char literals while preserving line numbers."""
    out: list[str] = []
    i = 0
    n = len(text)

    def blank_segment(start: int, end: int) -> None:
        out.extend("\n" if ch == "\n" else " " for ch in text[start:end])

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if ch == "/" and nxt == "/":
            end = text.find("\n", i)
            if end == -1:
                end = n
            blank_segment(i, end)
            i = end
            continue

        if ch == "/" and nxt == "*":
            depth = 1
            j = i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth += 1
                    j += 2
                elif text.startswith("*/", j):
                    depth -= 1
                    j += 2
                else:
                    j += 1
            blank_segment(i, j)
            i = j
            continue

        raw_prefix = None
        if ch == "r":
            raw_prefix = i + 1
        elif ch == "b" and nxt == "r":
            raw_prefix = i + 2
        if raw_prefix is not None and raw_prefix < n:
            j = raw_prefix
            while j < n and text[j] == "#":
                j += 1
            if j < n and text[j] == '"':
                hashes = j - raw_prefix
                close = '"' + "#" * hashes
                end = text.find(close, j + 1)
                end = n if end == -1 else end + len(close)
                blank_segment(i, end)
                i = end
                continue

        if ch == '"' or (ch == "b" and nxt == '"'):
            start = i
            j = i + (2 if ch == "b" else 1)
            while j < n:
                if text[j] == "\\":
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    j += 1
            blank_segment(start, j)
            i = j
            continue

        if ch == "'":
            # A char literal has a closing quote after one char or an escape.
            if i + 2 < n and text[i + 2] == "'":
                blank_segment(i, i + 3)
                i += 3
                continue
            if i + 3 < n and text[i + 1] == "\\" and text[i + 3] == "'":
                blank_segment(i, i + 4)
                i += 4
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def skip_ws(text: str, pos: int) -> int:
    while pos < len(text) and text[pos].isspace():
        pos += 1
    return pos


def find_attr_end(text: str, pos: int) -> int:
    """Return index just after a `#[...]` attribute starting at `pos`."""
    depth = 0
    j = pos
    while j < len(text):
        if text[j] == "[":
            depth += 1
        elif text[j] == "]":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return len(text)


def find_item_end(text: str, pos: int) -> int:
    """Return index just after the item starting at `pos`."""
    start = skip_ws(text, pos)
    if start >= len(text):
        return start
    brace = text.find("{", start)
    semi = text.find(";", start)
    if brace != -1 and (semi == -1 or brace < semi):
        depth = 0
        j = brace
        while j < len(text):
            if text[j] == "{":
                depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0:
                    return j + 1
            j += 1
        return len(text)
    return len(text) if semi == -1 else semi + 1


def mask_cfg_test_items(text: str) -> str:
    chars = list(text)
    pos = 0
    while True:
        match = CFG_TEST_RE.search(text, pos)
        if not match:
            break
        j = match.end()
        while True:
            k = skip_ws(text, j)
            if text.startswith("#[", k):
                j = find_attr_end(text, k)
            else:
                break
        end = find_item_end(text, j)
        for idx in range(match.start(), end):
            if chars[idx] not in "\r\n":
                chars[idx] = " "
        pos = max(end, match.end())
    return "".join(chars)


def is_test_file(path: Path) -> bool:
    name = path.name.lower()
    return "test" in name


def storage_type_for(text: str, start: int, end: int) -> str | None:
    """Find the nearest storage namespace call around one `DataKey` use."""
    left = start
    while left > 0 and text[left - 1] not in DELIMITERS:
        left -= 1
    before = list(STORAGE_RE.finditer(text, left, start))
    if before:
        return before[-1].group(1)

    right = end
    n = len(text)
    while right < n and text[right] not in DELIMITERS:
        right += 1
    after = list(STORAGE_RE.finditer(text, end, right))
    if after:
        return after[0].group(1)
    return None


def line_number(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


def brace_pairs(text: str) -> list[tuple[int, int]]:
    stack: list[int] = []
    pairs: list[tuple[int, int]] = []
    for pos, ch in enumerate(text):
        if ch == "{":
            stack.append(pos)
        elif ch == "}" and stack:
            pairs.append((stack.pop(), pos))
    return pairs


def enclosing_scope_end(pairs: list[tuple[int, int]], pos: int, end: int) -> int:
    containing = [close for open_, close in pairs if open_ < pos < close]
    return min(containing) if containing else end


def collect_accesses(
    src_root: Path,
) -> dict[str, dict[str, list[str]]]:
    accesses: dict[str, dict[str, list[str]]] = defaultdict(
        lambda: {"instance": [], "persistent": []}
    )
    for path in sorted(src_root.rglob("*.rs")):
        if is_test_file(path):
            continue
        raw = path.read_text(encoding="utf-8", errors="replace")
        marker_lines = {
            lineno
            for lineno, line in enumerate(raw.splitlines(), 1)
            if "storage-consistency: legacy-migration" in line
        }
        cleaned = mask_cfg_test_items(mask_source(raw))
        rel = path.relative_to(src_root.parent).as_posix()

        def is_migrating(pos: int) -> bool:
            lineno = line_number(cleaned, pos)
            return any(lineno + delta in marker_lines for delta in (-1, 0, 1))

        pairs = brace_pairs(cleaned)
        for match in DATA_KEY_RE.finditer(cleaned):
            variant = match.group(1)
            if variant == "Custom":
                continue
            storage = storage_type_for(cleaned, match.start(), match.end())
            if storage is not None and not is_migrating(match.start()):
                accesses[variant][storage].append(
                    f"{rel}:{line_number(cleaned, match.start())}"
                )

            # Resolve simple `let key = DataKey::Variant(...);` aliases so later
            # `storage().get(&key)` / `set(&key, ...)` calls are attributed too.
            stmt_start = match.start()
            while stmt_start > 0 and cleaned[stmt_start - 1] not in DELIMITERS:
                stmt_start -= 1
            prefix = cleaned[stmt_start : match.start()]
            binding = re.match(
                r"\s*let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]*)?=\s*$",
                prefix,
                re.DOTALL,
            )
            if not binding:
                continue
            ident = binding.group(1)
            scope_end = enclosing_scope_end(pairs, match.start(), len(cleaned))
            for use in re.finditer(
                rf"\b{re.escape(ident)}\b", cleaned[match.end() : scope_end]
            ):
                use_pos = match.end() + use.start()
                if is_migrating(use_pos):
                    continue
                storage = storage_type_for(cleaned, use_pos, use_pos + len(ident))
                if storage is not None:
                    accesses[variant][storage].append(
                        f"{rel}:{line_number(cleaned, use_pos)}"
                    )
    return accesses


def find_split_keys(
    accesses: dict[str, dict[str, list[str]]],
) -> dict[str, dict[str, list[str]]]:
    return {
        variant: uses
        for variant, uses in accesses.items()
        if uses["instance"] and uses["persistent"]
    }


def main() -> int:
    src_root = ROOT / "src"
    splits = find_split_keys(collect_accesses(src_root))
    new = sorted(set(splits) - KNOWN_SPLIT_KEYS)
    stale = sorted(KNOWN_SPLIT_KEYS - set(splits))

    for variant in new:
        uses = splits[variant]
        print(
            f"ERROR: DataKey::{variant} is accessed through both instance and "
            f"persistent storage"
        )
        for storage in ("instance", "persistent"):
            for location in uses[storage]:
                print(f"  {storage}: {location}")
    for variant in stale:
        print(
            f"ERROR: DataKey::{variant} is listed in KNOWN_SPLIT_KEYS but no "
            "longer uses both storage types; remove the entry"
        )

    if new or stale:
        return 1
    print(
        f"OK: {len(splits)} known split key(s), no new split-storage DataKeys."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
