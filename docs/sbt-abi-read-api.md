# SBT Read API (contract ABI)

The SBT feature modules are exposed through `QuorumCreditContract` so clients can
read SBT state on-chain. This page documents the read entry points, the shape of
the data they return, and the rules behind it. The module doc comments in
`src/sbt_*.rs` remain the authoritative spec; this page summarises them.

## Attribute evolution (issue #2261)

Module: `src/sbt_attribute_evolution.rs`

| Entry point | Returns |
| --- | --- |
| `get_sbt_attribute(sbt_id, attribute)` | `SbtAttributeRecord` |
| `get_sbt_attribute_history(sbt_id, attribute)` | `Vec<SbtAttributeHistoryEntry>` |

`SbtAttributeRecord`:

- `sbt_id`, `attribute` — the key `(sbt_id, attribute)`.
- `current_value` — the live value.
- `version` — 1-based counter, incremented on every evolve and rollback.
- `updated_at` — ledger timestamp when `current_value` was written.
- `history` — previous versions, oldest first, capped at 50 entries.

`SbtAttributeHistoryEntry`:

- `version` — the version number this value had.
- `value` — the value at that version.
- `timestamp` — ledger timestamp when *that* value was written (not when it was replaced).

Rules:

- Writes (`evolve_sbt_attribute`, `rollback_sbt_attribute`) require admin-threshold
  approval and are not exposed through the ABI.
- Rollback restores a value from history and records the restore as a new version.
- Unknown `(sbt_id, attribute)` returns `SbtAttributeNotFound`.

## Reputation (issue #2262)

_Section added in a later commit on this branch._

## Lineage (issue #2263)

_Section added in a later commit on this branch._

## Staking (issue #2264)

_Section added in a later commit on this branch._
