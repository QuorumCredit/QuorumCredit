# quorum-credit-broadcast-server

Real-time, multi-instance-safe event broadcast backend for the QuorumCredit dashboard
(issue #1142). Tails the SQLite event log written by
[`tools/indexer`](../tools/indexer) and fans events out to `dashboard/src/useLoanSocket.ts`
(socket.io, `/`) and `dashboard/src/useMetricsSocket.ts` (raw WebSocket, `/ws/metrics`),
resumable from any point, across as many replicas as you run.

```
Soroban RPC → tools/indexer (Rust) → indexer.db (SQLite `events` table)
                                              │
                                    bridge (tails table, leader-elected)
                                              │  publish(BroadcastEvent)
                                        PubSubBus (RedisBus in prod)
                                         /                        \
                          instance A (socket.io + ws)    instance B (socket.io + ws)  ...
                                 │                                │
                          dashboard clients                dashboard clients
```

## Why this exists

Before this service, `useLoanSocket`/`useMetricsSocket` had nothing real to connect
to — no server anywhere in the repo emitted the events they expect, and a naive
single-process implementation would break the moment the API layer runs as more than
one replica. This service is that server, built so any instance can serve any client
regardless of which instance actually observed the underlying event.

## Running locally

```bash
npm install
INDEXER_DB_PATH=../tools/indexer/indexer.db npm run dev
```

Without `REDIS_URL` set, it falls back to an in-process `LocalBus` — fine for a single
instance locally, **not** safe for more than one replica (a loud warning is logged).
The same applies to the `/api/auth/token` failed-login rate limiter
(`src/auth/rateLimiter.ts`, issue #1374): without `REDIS_URL` it falls back to an
in-process `LocalAuthRateLimiter` whose counters are private to that one instance, so
a credential-stuffing attacker gets `maxAttempts` free attempts *per replica* rather
than per deployment. Set `REDIS_URL` in any multi-replica deployment so
`RedisAuthRateLimiter` enforces one shared count across all instances.
For real multi-instance behavior:

```bash
cp .env.example .env        # then set REDIS_PASSWORD
docker compose up -d --wait # redis + two broadcast-server replicas, ports 4000 and 4001
```

Redis requires `REDIS_PASSWORD` and is published on `127.0.0.1:6379` only. Compose
refuses to start without the password. `--wait` returns once Redis and both replicas
report healthy.

## Config (env vars)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | HTTP/WS listen port |
| `REDIS_URL` | unset | Redis pub/sub backbone; required for >1 instance |
| `INDEXER_DB_PATH` | `indexer.db` | Path to the indexer's SQLite file (read-only) |
| `AUTH_SECRET` | dev default — **override in production** | HMAC signing key for tokens |
| `ALLOW_PRIVATE_WEBHOOK_HOSTS` | `false` | Allow private webhook destinations outside production only; setting `true` in production prevents startup |
| `TOKEN_TTL_SECONDS` | `300` | Issued-token lifetime |
| `CONN_QUEUE_MAX` | `500` | Per-connection outgoing queue capacity (see Backpressure) |
| `BRIDGE_POLL_INTERVAL_MS` | `250` | How often the bridge polls the indexer DB for new rows |
| `LEADER_LOCK_TTL_MS` | `5000` | Bridge leader-lock lease duration |
| `INSTANCE_ID` | random | Identifies this replica in logs/leader election |
| `RELAY_SERVER_PORT` | unset | Starts the relay server (see *Relay for multi-instance without Redis*) on this port |
| `RELAY_SERVER_HOST` | `127.0.0.1` | Bind address for the relay server |
| `RELAY_PORT` | unset | Connects this instance to a relay on this port when `REDIS_URL` is unset |
| `RELAY_HOST` | `127.0.0.1` | Host of the relay this instance connects to |

## Protocol

**Auth**: `POST /api/auth/token` with `{ "apiKey": "...", "borrower": "..." }` returns
`{ token, expiresAt }`. socket.io clients send it as `auth: { token }`; the raw-WS
client sends it as a `bearer.<token>` `Sec-WebSocket-Protocol` subprotocol on connect
(the legacy `?token=...` query parameter is deprecated — it still authenticates but
logs a warning, and is refused after the sunset date — because query strings are
recorded by proxies/load balancers/browser history). The server sends `auth_expiring`
ahead of hard expiry (30s default warning window) so clients can refresh in-band —
`auth:refresh` (socket.io) / `{type:"refresh_auth", token}` (raw WS) — without
dropping the connection. If a client never refreshes, the server sends `auth_expired`
and disconnects.

## API extensions

The service adds a bearer-token-authenticated GraphQL endpoint and versioned API
alongside the existing routes:

| Endpoint | Purpose |
|---|---|
| `POST /graphql` | Queries credentials, verifications, verification statistics, and indexed events. Query complexity is capped at 100; list arguments are bounded to 100. |
| `GET /api/v1/limits` | Current bearer-token tier, usage, limit, and reset time. |
| `GET /api/v1/retry-stats` | Per-operation retry attempts, retries, outcomes, and accumulated delay. |
| `POST /api/v1/credentials/import/batch` | Import up to 500 credentials as a JSON array or CSV (`holderId,type,issuer,expiresAt,metadata`). Returns `202` with an import ID and row-level results. |
| `GET /api/v1/credentials/import/{importId}` | Poll batch progress and row-level validation/import results; only the submitting API identity can read it. |

JSON rows use `holderId`, `type` (`identity`, `education`, `professional`, or
`financial`), `issuer`, `expiresAt` (future Unix timestamp in seconds), and
optional object-valued `metadata`. Both formats are limited to 2 MiB. Import
tracking and the existing credential store are in memory: records do not survive
restart or replicate between instances; durable credential storage is outside the
service's current storage design.

Provisioned API keys default to the `free` tier. `API_KEY_TIERS` accepts a JSON
object mapping each provisioned key's SHA-256 hash to `free`, `pro`, or
`enterprise`. `/api/v1/*` bearer tokens carry that tier and return `X-RateLimit-*`
headers. Defaults are 100, 1,000, and 10,000 requests per minute respectively;
`API_RATE_LIMIT_FREE`, `API_RATE_LIMIT_PRO`, `API_RATE_LIMIT_ENTERPRISE`, and
`API_RATE_LIMIT_WINDOW_MS` override the quotas. `REDIS_URL` enables atomic shared
limits across replicas; without it, limits are per process. Retry statistics are
also process-local.

Retries use `RetryExecutor` (`src/resilience/retry.ts`) with per-operation
policies and full jitter over capped exponential delays. Webhook delivery retains
its five retries, 500 ms base, and 8 s cap; other operations can configure
policies with `setPolicy`.

**Resume cursor**: every broadcast event carries the underlying indexer row's `id`
(monotonic). Loan-stream clients pass `since` on `subscribe({borrower, since})` to
replay everything they missed before going live. Metrics is a cumulative gauge, not a
list, so a reconnecting client just gets the current cumulative snapshot rather than a
replay of every intermediate one.

**Backpressure / drop policy**: each connection has a bounded outgoing queue
(`CONN_QUEUE_MAX`, `src/ws/connectionQueue.ts`). When it's full, the *oldest* queued
message is dropped to make room for the newest (favor current state over stale state —
every message here is a snapshot-able update, not an irreversible command), and the
client receives a `resync_required{resumeFrom}` control frame so it can request a
replay instead of silently sitting on a gap. Drops increment
`qc_broadcast_messages_dropped_total`, exposed at `GET /metrics`.

## Known gap: loan record fidelity

`tools/indexer`'s event decoder (`indexer.rs::simplify_value`) doesn't currently
extract a real on-chain loan id, deadline, or voucher list from event values — only
borrower/amount/purpose for `loan/request` and borrower/payment for `loan/repay|slash`.
`src/bridge/loanProjector.ts` builds the best `LoanRecord` it can from what's actually
decoded (a borrower-keyed synthetic id, cumulative repay tracking, no fabricated
deadline/voucher data), documented in that file. Full fidelity requires teaching the
indexer's decoder about the complete LoanRecord ABI — a Rust change to
`tools/indexer` that deserves its own review and is out of scope here.

## Relay for multi-instance without Redis

The relay is a small newline-delimited JSON pub/sub and lock server
(`src/pubsub/relayServer.ts`). It lets instances share events and the bridge leader lock
without Redis. It is **not** a Redis replacement and has no authentication, so bind it only
to a trusted network. Production deployments should use `REDIS_URL`.

Configure one instance to run the relay and the others to connect to it:

```bash
# Relay host (runs the server, listens on loopback by default)
RELAY_SERVER_PORT=7001 npm start

# Each other instance (same host, or set RELAY_HOST / RELAY_SERVER_HOST for another host)
RELAY_PORT=7001 npm start
```

Rules:
- `REDIS_URL` takes precedence. When it is set, `RELAY_PORT` is ignored.
- With neither set, the instance uses an in-process bus, which is not multi-instance-safe.
- To reach the relay from another host, set `RELAY_SERVER_HOST=0.0.0.0` (or a specific
  interface) on the relay host and `RELAY_HOST` on clients. Only do this on a network you
  trust.
- The relay process logs a warning at startup to make the unauthenticated mode visible.

## Tests

```bash
npm test                    # fast, hermetic unit tests (LocalBus, no external services)
npm run test:multi-instance # spawns two real OS processes, proves cross-instance
                             # delivery + asserts p99 < 200ms, plus a shared lock test
                             # (kept out of `npm test` since it's heavier). Without
                             # REDIS_URL it uses a test-only relay stand-in for Redis.
REDIS_URL=redis://127.0.0.1:6379 npm run test:multi-instance
                             # same suite against real Redis (RedisBus), plus the
                             # cross-instance WS aggregate rate-limiter test. This is
                             # what CI runs (.github/workflows/server-multi-instance.yml)
                             # on changes under server/src/ws or server/src/pubsub.
npm run loadtest -- --connections 200   # smoke-scale; see scripts/loadtest.ts for
                                         # how to run the full 5k-10k target
```

## Relation to `tools/indexer`

This service only *reads* the indexer's SQLite file (`better-sqlite3`, `readonly:
true`) — it never writes to it, so there's no contention with the indexer process.
Run them side by side, pointed at the same `--db-path`/`INDEXER_DB_PATH`.

## Credential search, status stream, idempotency and deprecation (#1742–#1745)

- **Issuer pattern search (#1742)** — `GET /api/v1/credentials/search?issuer_pattern=<regex>`
  (optional `case_sensitive`, `status`, `type`, `limit`, `offset`). Patterns are validated
  (max 256 chars, no nested quantifiers or backreferences), compiled regexes are LRU-cached,
  and matching runs once per distinct issuer via an issuer index.
- **Credential status WebSocket (#1743)** — `/ws/credentials/status`, authenticating with
  the token in a `bearer.<jwt>` `Sec-WebSocket-Protocol` subprotocol (the `?token=`
  query parameter is deprecated — see #2156). Send
  `{"type":"subscribe","credentialIds":[...]}` or `{"type":"subscribe","holderId":"..."}`;
  the server replies with a `snapshot` per credential, then `delta` frames containing only
  the changed fields. Connections are admitted through a pool with global and per-client caps.
- **Idempotency keys (#1744)** — send `Idempotency-Key` on POST/PUT/PATCH/DELETE. Retries
  replay the stored response (`Idempotent-Replayed: true`); in-flight duplicates get 409, and
  reusing a key with a different payload gets 422. Records expire after 24h and are swept
  every 10 minutes.
- **Deprecation headers (#1745)** — deprecated endpoints return `Deprecation`, `Sunset`,
  `Link` and `Warning: 299` headers. Usage is counted per endpoint/client
  (`qc_deprecated_endpoint_requests_total`), alerts are raised (throttled, escalating near
  sunset), and `GET /api/v1/deprecations` reports registered endpoints and usage.
