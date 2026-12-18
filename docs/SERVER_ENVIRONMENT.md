# Server environment variables

Reference for every environment variable the broadcast server (`server/`) reads.
Issue #2294. `server/scripts/check-env-docs.mjs` runs in CI and fails if the server
reads a variable that is not listed here and in `server/.env.example`.

Booleans are matched as exact strings: only `true` enables a switch. Integers that
fail to parse fall back to the default.

## Security-relevant switches

These change the security posture. Leave them at their defaults in production.

| Variable | Default | Type | Security impact |
|---|---|---|---|
| `NODE_ENV` | unset | string | `production` turns on fail-fast checks: a weak `AUTH_SECRET`, missing `API_KEY_HASHES`, missing Soroban configuration, and `ALLOW_PRIVATE_WEBHOOK_HOSTS=true` each stop startup. Outside production they only warn. |
| `AUTH_SECRET` | `dev-insecure-secret-change-me` | string, 32+ characters | HMAC secret that signs bearer tokens. The default is public. Production refuses to start with the default or with a value shorter than 32 characters. |
| `ALLOW_INSECURE_HTTP` | unset (`false`) | `true` to enable | When `true`, the request validator stops requiring HTTPS. Use it for local development only. Leaving it on in production sends bearer tokens and API keys in cleartext. |
| `ALLOW_PRIVATE_WEBHOOK_HOSTS` | unset (`false`) | `true` to enable | When `true`, webhook URLs may point at private or loopback addresses (SSRF risk). Refused when `NODE_ENV=production`. |
| `API_KEY_HASHES` | unset | comma-separated SHA-256 hex digests | Allow-list of API keys, stored as hashes. Entries that are not 64 hex characters are ignored. Required when `NODE_ENV=production`; an empty list means no API key is valid. |
| `API_KEY_TIERS` | unset | JSON object `{ "<sha256 hex>": "free" \| "pro" \| "enterprise" }` | Rate-limit tier for each key hash. Invalid JSON or an unknown tier stops startup. |
| `API_KEY_ROLES` | unset | JSON object `{ "<sha256 hex>": "<role>" }` | Role for each key hash. Invalid JSON is ignored silently, so a typo leaves keys without roles. |
| `TRUSTED_PROXIES` | unset (no proxies trusted) | comma-separated IP addresses | Proxies whose `X-Forwarded-For` and `X-Forwarded-Proto` headers are believed. Trusting an address you do not control lets clients spoof their IP (rate-limit and audit bypass) and fake HTTPS. |
| `WS_ALLOWED_ORIGINS` | unset (no origins) | comma-separated origins | Origins allowed to open the loan socket (CORS). Use `*` only if you accept any site reading the stream. |

## Core

| Variable | Default | Type | Description |
|---|---|---|---|
| `PORT` | `4000` | integer | HTTP and WebSocket listen port. Also used for the default local region URL. |
| `INSTANCE_ID` | generated per process | string | Identifier for this instance in logs and leader election. Set a stable value per replica. |
| `SERVICE_VERSION` | `dev` | string | Version reported by the health and status endpoints. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` | Minimum level written to the JSON logs. Unknown values fall back to `info`. |
| `INDEXER_DB_PATH` | `indexer.db` | path | SQLite file the indexer writes and the server reads. |
| `REDIS_URL` | unset | URL | Redis for pub/sub, revocation, rate limiting and recurring payments. Unset uses in-process stores that are **not safe with more than one replica**. |
| `TOKEN_TTL_SECONDS` | `300` | integer | Lifetime of issued bearer tokens, in seconds. |

## HTTP rate limits

| Variable | Default | Type | Description |
|---|---|---|---|
| `API_RATE_LIMIT_WINDOW_MS` | `60000` | integer (ms) | Length of the rate-limit window. |
| `API_RATE_LIMIT_FREE` | `100` | integer | Requests per window for the `free` tier. |
| `API_RATE_LIMIT_PRO` | `1000` | integer | Requests per window for the `pro` tier. |
| `API_RATE_LIMIT_ENTERPRISE` | `10000` | integer | Requests per window for the `enterprise` tier. |

## Verification

| Variable | Default | Type | Description |
|---|---|---|---|
| `VERIFICATION_CACHE_TTL_MS` | `60000` | positive number (ms) | How long a verification result is cached. Zero, negative or invalid values use the default. A longer TTL keeps a revoked or expired verification visible for longer. |

## WebSocket

| Variable | Default | Type | Description |
|---|---|---|---|
| `CONN_QUEUE_MAX` | `500` | integer | Maximum queued outbound frames per connection before the connection is dropped. |
| `WS_HEARTBEAT_INTERVAL_MS` | `30000` | integer (ms) | Interval between heartbeat pings. |
| `WS_IDLE_TIMEOUT_MS` | `60000` | integer (ms) | A connection that does not answer a heartbeat within this time is closed. |

Inbound WebSocket frames are capped at 64 KiB on every socket (not configurable by
environment variable).

## Bridge and leader election

| Variable | Default | Type | Description |
|---|---|---|---|
| `BRIDGE_POLL_INTERVAL_MS` | `250` | integer (ms) | How often the bridge polls the indexer for new events. |
| `LEADER_LOCK_TTL_MS` | `5000` | integer (ms) | Lifetime of the leader lock. Only the leader publishes events, so this bounds failover time. |

## Soroban (contract) connection

| Variable | Default | Type | Description |
|---|---|---|---|
| `SOROBAN_RPC_URL` | unset | URL | Soroban RPC endpoint. Required when `NODE_ENV=production`. Without it the server uses a no-op RPC client. |
| `QUORUM_CREDIT_CONTRACT_ID` | unset | contract address | Deployed QuorumCredit contract. Required when `NODE_ENV=production`. |
| `SOROBAN_KEEPER_SECRET_KEY` | unset | Stellar secret key (`S...`) | Keeper account that signs contract calls. **Secret: store in a secrets manager, never in a committed file.** Required when `NODE_ENV=production`. |

## Cost allocation

| Variable | Default | Type | Description |
|---|---|---|---|
| `CONTRACT_FEE_STROOPS_PER_TX` | `100000` | integer (stroops) | Contract fee charged per transaction, used in cost reports. |
| `API_SERVER_MONTHLY_COST_CENTS` | `0` | integer (cents) | Monthly API server cost, used in cost reports. |
| `STORAGE_MONTHLY_COST_CENTS` | `0` | integer (cents) | Monthly storage cost, used in cost reports. |
| `STROOPS_TO_CENTS_RATE` | unset | number | Conversion rate from stroops to cents. Unset leaves the conversion disabled. |

## Partition guard

| Variable | Default | Type | Description |
|---|---|---|---|
| `PARTITION_FAILURE_THRESHOLD` | `5` | integer | Consecutive failures before the partition guard treats a backend as partitioned. |
| `PARTITION_MAX_QUEUED_WRITES` | `500` | integer | Writes queued while partitioned before further writes are rejected. |

## Regions

| Variable | Default | Type | Description |
|---|---|---|---|
| `REGION_ID` | `local` | string | This instance's region identifier, used in cross-region replication. |
| `REGION_CONFIGS` | unset (single local region) | JSON array of region objects | Region topology: `id`, `name`, `apiBaseUrl`, `group`, `isPrimary`. Invalid JSON falls back to the single local region with a warning. |
| `REGION_STRATEGY` | `primary-first` | `primary-first`, `nearest`, `round-robin`, `active-active` | Routing strategy across regions. Unknown values fall back to `primary-first`. |
