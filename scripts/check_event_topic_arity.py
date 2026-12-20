#!/usr/bin/env python3
"""Fail when one event topic is published with more than one payload arity (issue #2331).

Indexers select a contract event by its topics, then decode the data with one
fixed shape. If two call sites publish the same topics with payload tuples of
different lengths, one of them is decoded incorrectly. This check reads every
`env.events().publish(topics, data)` call in src/ (test files excluded), keys it
by its literal topic symbols and fails when a key has more than one data arity.

Only topics made entirely of `symbol_short!("..")` / `Symbol::new(.., "..")`
literals are checked; a topic built from a runtime value cannot be keyed
statically and is skipped.

Usage:
  python3 scripts/check_event_topic_arity.py          # check src/
  python3 scripts/check_event_topic_arity.py DIR...   # check other source roots
"""
from __future__ import annotations

import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLISH = re.compile(r"\.publish\s*\(")
SYMBOL = re.compile(r'^(?:symbol_short!\s*\(\s*"([^"]*)"\s*\)|Symbol::new\s*\([^,]+,\s*"([^"]*)"\s*\))$')
LINE_COMMENT = re.compile(r"//[^\n]*")
BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.S)
STRING = re.compile(r'"(?:\\.|[^"\\])*"')


def strip_comments(text: str) -> str:
    """Blank out comments while keeping offsets (and so line numbers) stable."""

    def blank(match: re.Match[str]) -> str:
        return re.sub(r"[^\n]", " ", match.group(0))

    # Hide string contents first so `//` inside a string is not taken as a comment.
    strings: list[str] = []

    def keep(match: re.Match[str]) -> str:
        strings.append(match.group(0))
        return f'"\0{len(strings) - 1}\0"'.ljust(len(match.group(0)))

    masked = STRING.sub(keep, text)
    masked = BLOCK_COMMENT.sub(blank, masked)
    masked = LINE_COMMENT.sub(blank, masked)
    return re.sub(r'"\0(\d+)\0" *', lambda m: strings[int(m.group(1))], masked)


def split_top_level(body: str) -> list[str]:
    """Split `body` on commas that are not nested in (), [], {} or a string."""
    parts, depth, start, in_str, i = [], 0, 0, False, 0
    while i < len(body):
        ch = body[i]
        if in_str:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(body[start:i])
            start = i + 1
        i += 1
    parts.append(body[start:])
    return [p.strip() for p in parts if p.strip()]


def call_args(text: str, open_paren: int) -> tuple[str, int] | None:
    """Return the text inside the parentheses opened at `open_paren` and its end."""
    depth, in_str, i = 0, False, open_paren
    while i < len(text):
        ch = text[i]
        if in_str:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren + 1 : i], i
        i += 1
    return None


def tuple_items(expr: str) -> list[str] | None:
    """Items of a tuple literal `(a, b, ..)`, or None if `expr` is not one."""
    expr = expr.strip()
    if not (expr.startswith("(") and expr.endswith(")")):
        return None
    inner = call_args(expr, 0)
    if inner is None or inner[1] != len(expr) - 1:
        return None  # e.g. `(a).b()` - parentheses do not wrap the whole expression
    body = inner[0]
    items = split_top_level(body)
    # `(x)` is a parenthesised expression, `(x,)` a one-tuple.
    if len(items) == 1 and not body.rstrip().endswith(","):
        return None
    return items


def topic_key(expr: str) -> tuple[str, ...] | None:
    items = tuple_items(expr)
    if items is None:
        items = [expr.strip()]
    names = []
    for item in items:
        match = SYMBOL.match(item)
        if not match:
            return None
        names.append(match.group(1) if match.group(1) is not None else match.group(2))
    return tuple(names)


def data_arity(expr: str) -> int:
    items = tuple_items(expr)
    return 1 if items is None else len(items)


def is_test_file(path: Path) -> bool:
    return path.name.endswith(("_test.rs", "_tests.rs")) or path.name == "tests.rs" or "tests" in path.parts


def publishes(path: Path) -> list[tuple[tuple[str, ...], int, int]]:
    """(topic key, data arity, line) for every statically-keyed publish in `path`."""
    text = strip_comments(path.read_text(encoding="utf-8"))
    found = []
    for match in PUBLISH.finditer(text):
        args = call_args(text, match.end() - 1)
        if args is None:
            continue
        parts = split_top_level(args[0])
        if len(parts) != 2:
            continue
        key = topic_key(parts[0])
        if key is None:
            continue
        line = text.count("\n", 0, match.start()) + 1
        found.append((key, data_arity(parts[1]), line))
    return found


def find_conflicts(roots: list[Path]) -> dict[tuple[str, ...], dict[int, list[str]]]:
    shapes: dict[tuple[str, ...], dict[int, list[str]]] = defaultdict(lambda: defaultdict(list))
    for root in roots:
        for path in sorted(root.rglob("*.rs")):
            if is_test_file(path.relative_to(root)):
                continue
            for key, arity, line in publishes(path):
                try:
                    where = path.relative_to(ROOT)
                except ValueError:
                    where = path
                shapes[key][arity].append(f"{where.as_posix()}:{line}")
    return {key: dict(by_arity) for key, by_arity in shapes.items() if len(by_arity) > 1}


def main(argv: list[str]) -> int:
    roots = [Path(a).resolve() for a in argv] or [ROOT / "src"]
    conflicts = find_conflicts(roots)
    if conflicts:
        print("Event topics published with more than one payload arity:", file=sys.stderr)
        for key in sorted(conflicts):
            print(f"  {key}:", file=sys.stderr)
            for arity in sorted(conflicts[key]):
                print(f"    {arity} field(s): {', '.join(conflicts[key][arity])}", file=sys.stderr)
        print("Give each payload shape its own topic, or add a version field.", file=sys.stderr)
        return 1
    print("Every event topic is published with a single payload arity.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
