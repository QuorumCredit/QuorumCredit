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

Module: `src/sbt_lineage.rs`

| Entry point | Returns |
| --- | --- |
| `get_sbt_lineage_node(sbt_id)` | `Option<SbtLineageNode>` |
| `trace_sbt_lineage(sbt_id)` | `Vec<u64>` — ancestor chain, `sbt_id` first, root last |

`SbtLineageNode`:

- `sbt_id` — the SBT this node describes.
- `parent_sbt_id` — direct parent; `0` marks a root credential.
- `holder` — holder address of this SBT.
- `registered_at` — ledger timestamp when the lineage record was created.
- `label` — optional human-readable tag such as `"renewal"` or `"delegation"`.

Lineage model: each SBT has at most one parent, so the graph is a forest of chains,
not a DAG. Example for a three-generation lineage:

```text
root (id=1, parent=0)
  └── child (id=2, parent=1)
        └── grandchild (id=3, parent=2)

trace_sbt_lineage(3) == [3, 2, 1]
```

Rules:

- Registration (`record_sbt_lineage`) requires admin-threshold approval and is not
  exposed through the ABI. A lineage record can be written once per SBT; self-parenting
  is rejected.
- Traversal stops at a root, at a missing record, on a detected cycle, or after 100
  hops, so the returned chain is always bounded and always includes `sbt_id`.
- An SBT with no lineage record returns `[sbt_id]` and no node.

## Staking (issue #2264)

Module: `src/sbt_staking.rs`

| Entry point | Auth | Returns |
| --- | --- | --- |
| `get_sbt_stake(holder, sbt_id)` | none | `Option<SbtStakeRecord>` |
| `stake_sbt(holder, sbt_id, amount, duration)` | holder | `Result<(), ContractError>` |
| `claim_sbt_reward(holder, sbt_id)` | holder | `Result<(), ContractError>` |

`SbtStakeRecord`:

- `sbt_id`, `holder`, `amount` (stroops) — the stake.
- `lock_duration_secs`, `staked_at`, `unlocks_at` — the lock window.
- `reward` — computed and locked in at stake time.
- `claimed` — set once the payout has been made.

Rules:

- One active stake per `(holder, sbt_id)`. Restaking is allowed after a claim.
- `stake_sbt` transfers `amount` from the holder into the contract. `amount` must be
  positive and `duration` within the configured lock bounds.
- `claim_sbt_reward` pays `amount + reward` once `unlocks_at` has passed. Before that it
  returns `StakeNotUnlocked`.
- The reward is paid from the contract balance, so the admin must keep it funded.
