import type { Server as HttpServer, IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { verifyToken, isExpiringSoon } from "../auth/tokens.js";
import { ConnectionQueue } from "./connectionQueue.js";
import type { EventStore } from "../bridge/eventStore.js";
import { MetricsAggregator } from "../bridge/metricsAggregator.js";
import type { PubSubBus } from "../pubsub/PubSubBus.js";
import {
  EVENTS_CHANNEL,
  type BroadcastEvent,
  type MetricsClientFrame,
  type MetricsServerFrame,
  type ProtocolMetrics,
} from "../types.js";
import { metrics as opsMetrics } from "../http/metricsRegistry.js";
import { buildWsAggregateRateLimiter } from "./wsAggregateRateLimiter.js";
import { extractWsToken, selectAuthSubprotocol } from "./wsAuthToken.js";
import { resolveMaxPayloadBytes } from "./wsPayloadLimit.js";

export interface MetricsWsServerOptions {
  httpServer: HttpServer;
  bus: PubSubBus;
  store: EventStore;
  authSecret: string;
  revocationStore: RevocationStore;
  connectionQueueMax: number;
  /** Largest inbound frame accepted, measured after decompression. Default 64 KiB (issue #2293). */
  maxPayloadBytes?: number;
  path?: string;
  authExpiryWarningMs?: number;
  /**
   * Application-level ping/pong heartbeat interval (ms). The server sends a
   * WebSocket ping frame at this cadence. Default: 30 000.
   */
  heartbeatIntervalMs?: number;
  /**
   * How long (ms) after the last pong (or initial connect) before the server
   * treats the connection as a half-open/idle zombie and tears it down.
   * Default: 60 000.
   */
  idleTimeoutMs?: number;
  /**
   * Redis URL for the aggregate cross-instance rate limiter. When set, inbound
   * messages are counted against a shared per-key budget across all replicas.
   * When undefined, an in-process limiter is used instead (NOT safe for
   * multi-replica production).
   */
  redisUrl?: string;
  /**
   * Issue #2156: date after which `?token=` query-string auth is refused. Before
   * it, a query-string token still authenticates but logs a deprecation warning.
   * Defaults to the standard shared sunset date. Token-in-header auth (the
   * recommended path) is unaffected.
   */
  queryTokenSunsetDate?: Date;
}

interface ConnState {
  queue: ConnectionQueue<MetricsServerFrame>;
  token: string;
  authTimer: ReturnType<typeof setInterval>;
  /** Aggregate cross-instance rate limiter keyed by IP/token. */
  aggregateRateLimiter: ReturnType<typeof buildWsAggregateRateLimiter>;
  /** Timer that sends ping frames at heartbeatIntervalMs cadence. */
  heartbeatTimer: ReturnType<typeof setInterval>;
  /** Timer that fires idleTimeoutMs after the last pong (or connect). */
  idleTimer: ReturnType<typeof setTimeout>;
}

/** Close code sent when a connection is killed for idle/heartbeat timeout. */
export const WS_CLOSE_IDLE_TIMEOUT = 4008;

/**
 * Raw WebSocket wiring for /ws/metrics, consumed by
 * dashboard/src/useMetricsSocket.ts. Auth is carried in the
 * `Sec-WebSocket-Protocol` handshake header (`bearer.<token>`, see
 * wsAuthToken.ts) since a plain WebSocket handshake has no room for a custom auth
 * exchange the way socket.io's does; the legacy `?token=` query parameter is
 * deprecated (warns on use, refused after the sunset date). Resume is still carried
 * on the query string as `?since=<lastEventId>` (a non-secret cursor); token
 * refresh happens via an in-band `{type:"refresh_auth", token}` client frame.
 *
 * Heartbeat / idle timeout: the server sends a WebSocket-level ping frame every
 * `heartbeatIntervalMs`. The `ws` library automatically responds with a pong, and we
 * listen for the "pong" event to reset the idle deadline. If no pong arrives within
 * `idleTimeoutMs` the connection is torn down, its ConnectionQueue and subscription
 * state are released, and the qc_ws_idle_closed_total counter is incremented.
 */
export function attachMetricsWsServer(opts: MetricsWsServerOptions): WebSocketServer {
  const path = opts.path ?? "/ws/metrics";
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: resolveMaxPayloadBytes(opts.maxPayloadBytes),
    handleProtocols: selectAuthSubprotocol,
  });
  const states = new Map<WebSocket, ConnState>();
  const warningMs = opts.authExpiryWarningMs ?? 30_000;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 30_000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;

  const busHandler = (message: string): void => {
    let parsed: BroadcastEvent;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const frame: MetricsServerFrame = { type: "snapshot", id: parsed.eventId, metrics: parsed.metrics };

    for (const [socket, state] of states) {
      const dropped = state.queue.push(
        frame,
        () => {
          opsMetrics.incLabeledCounter("qc_ws_queue_drops_total", "type", "metrics");
        }
      );
      flush(socket, state);
      if (dropped) {
        opsMetrics.incCounter("qc_broadcast_messages_dropped_total");
        send(socket, { type: "resync_required", reason: "queue_overflow", resumeFrom: parsed.eventId });
      }
    }
  };

  void opts.bus.subscribe(EVENTS_CHANNEL, busHandler);

  opts.httpServer.on("upgrade", async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? "", "http://internal");
    if (url.pathname !== path) return;

    // Issue #2156: prefer the Sec-WebSocket-Protocol header over the deprecated
    // ?token= query string, which leaks the token into proxy/browser logs.
    const resolution = extractWsToken(req, { queryTokenSunsetDate: opts.queryTokenSunsetDate });
    if (resolution.source === "query") {
      opsMetrics.incLabeledCounter("qc_ws_query_token_auth_total", "server", "metrics");
    }
    if (resolution.refused) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = resolution.token ?? "";
    const result = await verifyToken(opts.authSecret, token, opts.revocationStore);
    if (!result.valid) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const since = Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0;

      // ── heartbeat / idle-timeout setup ────────────────────────────────────
      const scheduleIdleTimer = (): ReturnType<typeof setTimeout> =>
        setTimeout(() => {
          const s = states.get(ws);
          if (!s) return;
          clearInterval(s.heartbeatTimer);
          clearInterval(s.authTimer);
          clearTimeout(s.idleTimer);
          states.delete(ws);
          opsMetrics.setGauge("qc_broadcast_metrics_connections", states.size);
          opsMetrics.incCounter("qc_ws_idle_closed_total");
          ws.close(WS_CLOSE_IDLE_TIMEOUT, "idle_timeout");
        }, idleTimeoutMs);

      const heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, heartbeatIntervalMs);

      const state: ConnState = {
        queue: new ConnectionQueue(opts.connectionQueueMax),
        token,
        authTimer: setInterval(() => void checkAuthExpiry(ws, states, opts.authSecret, warningMs, opts.revocationStore), 5000),
        aggregateRateLimiter: buildWsAggregateRateLimiter(opts.redisUrl),
        heartbeatTimer,
        idleTimer: scheduleIdleTimer(),
      };
      states.set(ws, state);
      opsMetrics.setGauge("qc_broadcast_metrics_connections", states.size);

      // Pong resets the idle deadline.
      ws.on("pong", () => {
        clearTimeout(state.idleTimer);
        state.idleTimer = scheduleIdleTimer();
      });

      // Metrics are a cumulative gauge, not a per-item list: a reconnecting client
      // needs "the current snapshot", not a replay of every intermediate one, so we
      // always compute the latest cumulative snapshot from the full event history
      // regardless of `since` (which only affects the initial loan replay).
      void since;
      const { id, metrics } = computeCurrentSnapshot(opts.store);
      send(ws, { type: "snapshot", id, metrics });

      ws.on("message", async (data) => {
        let frame: MetricsClientFrame;
        try {
          frame = JSON.parse(data.toString());
        } catch {
          return;
        }

        const aggregateKey = req.socket.remoteAddress ?? "unknown";
        if (await state.aggregateRateLimiter.isBlocked(aggregateKey)) {
          send(ws, { type: "rate_limited" });
          return;
        }
        await state.aggregateRateLimiter.recordHit(aggregateKey);

        if (frame.type === "refresh_auth" && typeof frame.token === "string") {
          const refreshed = await verifyToken(opts.authSecret, frame.token, opts.revocationStore);
          if (refreshed.valid) {
            state.token = frame.token;
          } else {
            send(ws, { type: "auth_expired" });
            ws.close(4001, "auth_expired");
          }
        }
      });

      ws.on("close", () => {
        clearInterval(state.heartbeatTimer);
        clearTimeout(state.idleTimer);
        clearInterval(state.authTimer);
        states.delete(ws);
        opsMetrics.setGauge("qc_broadcast_metrics_connections", states.size);
      });
    });
  });

  return wss;
}

function flush(socket: WebSocket, state: ConnState): void {
  const items = state.queue.drainAll();
  for (const item of items) send(socket, item);
}

function send(socket: WebSocket, frame: MetricsServerFrame): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

async function checkAuthExpiry(
  socket: WebSocket,
  states: Map<WebSocket, ConnState>,
  secret: string,
  warningMs: number,
  revocationStore: RevocationStore
): Promise<void> {
  const state = states.get(socket);
  if (!state) return;
  const result = await verifyToken(secret, state.token, revocationStore);
  if (!result.valid) {
    send(socket, { type: "auth_expired" });
    socket.close(4001, "auth_expired");
    return;
  }
  if (isExpiringSoon(result.payload, warningMs)) {
    send(socket, { type: "auth_expiring", expiresAt: result.payload.exp * 1000 });
  }
}

/** Replays the full event history through a fresh aggregator to get the true
 * cumulative snapshot for a newly-connecting client. Cheap at this protocol's event
 * volume; if that stops being true, the bridge (which already maintains a live
 * aggregator) should expose a "current snapshot" query instead of every connection
 * re-deriving it independently. */
function computeCurrentSnapshot(store: EventStore): { id: number; metrics: ProtocolMetrics } {
  const aggregator = new MetricsAggregator();
  const rows = store.getEventsSince(0);
  let metrics: ProtocolMetrics = {
    tvl: 0,
    active_loans: 0,
    total_loans: 0,
    defaulted_loans: 0,
    default_rate: 0,
    total_yield_distributed: 0,
    slash_count: 0,
    fee_revenue: 0,
    top_borrowers: [],
    top_vouchers: [],
    timestamp: 0,
  };
  let id = 0;
  for (const row of rows) {
    metrics = aggregator.applyEvent(row);
    id = row.id;
  }
  return { id, metrics };
}
