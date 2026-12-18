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

Module: `src/sbt_reputation.rs`

| Entry point | Returns |
| --- | --- |
| `get_holder_reputation(holder)` | `i64` — decay-adjusted score, floored at 0 |
| `get_reputation_history(holder)` | `Vec<ReputationHistoryEntry>` |

`ReputationHistoryEntry` (one entry per score update, oldest first):

- `timestamp` — ledger timestamp of the update.
- `score` — the holder's score after the delta was applied.
- `delta` — the signed change that caused this entry (positive = reward, negative = penalty).

Rules:

- Updates (`update_holder_reputation`) require admin-threshold approval and are not
  exposed through the ABI. A single delta is capped at ±1000.
- History is bounded to the most recent 50 entries (oldest dropped first).
- Passive decay is applied at read time; it is not written to history. A holder
  with no record has score 0 and an empty history.

## Lineage (issue #2263)

_Section added in a later commit on this branch._

## Staking (issue #2264)

_Section added in a later commit on this branch._
