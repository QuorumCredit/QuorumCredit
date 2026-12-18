import { logger } from "./logging/logger.js";
import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { LocalBus } from "./pubsub/LocalBus.js";
import { RedisBus } from "./pubsub/RedisBus.js";
import type { PubSubBus } from "./pubsub/PubSubBus.js";
import { RelayBus } from "./pubsub/RelayBus.js";
import { startRelayServer, type RelayServerHandle } from "./pubsub/relayServer.js";
import type { RelayConfig } from "./config.js";
import { quorumPolicyStore } from "./quorum/quorumPolicy.js";
import { EventStore } from "./bridge/eventStore.js";
import { Bridge } from "./bridge/bridge.js";
import { attachLoanSocketServer } from "./ws/loanSocketServer.js";
import { attachMetricsWsServer } from "./ws/metricsWsServer.js";
import { attachCredentialStatusWsServer } from "./ws/credentialStatusWsServer.js";
import { withIdempotency, defaultIdempotencyStore } from "./http/idempotency.js";
import { handleHttpRequest } from "./http/routes.js";
import { metrics } from "./http/metricsRegistry.js";
import * as insuranceMarketplace from "./insurance-marketplace.js";
import { buildRevocationStore } from "./auth/jtiRevocationStore.js";
import { buildSorobanRpcClient } from "./soroban/rpcClient.js";
import { buildRecurringPaymentStore } from "./recurring/recurringPaymentStore.js";
import { FacetedSearchService } from "./search/facetedSearch.js";
import { buildApiRateLimiter } from "./auth/apiRateLimiter.js";
import { loadApiKeyStore } from "./auth/apiKeyStore.js";
// Issue #1751 — Multi-Region API Availability: start the health-check loop
import { regionHealthChecker } from "./http/crossRegionReplication.js";
// Issue #2288: graceful shutdown with awaited closes and a deadline.
import {
  closeHttpServer,
  closeSocketIoServer,
  closeWebSocketServer,
  runGracefulShutdown,
} from "./shutdown.js";

/**
 * Chooses the pub/sub backend: Redis when REDIS_URL is set; otherwise the relay when this
 * instance is configured to use one (#2298); otherwise an in-process bus, which is not
 * multi-instance-safe.
 */
export function buildBus(
  redisUrl: string | undefined,
  relay?: { host: string; port: number }
): PubSubBus {
  if (redisUrl) return new RedisBus(redisUrl);
  if (relay) return new RelayBus(relay.host, relay.port);
  console.warn(
    "[quorum-credit-broadcast-server] REDIS_URL not set — using an in-process pub/sub bus. " +
      "This is NOT multi-instance-safe and must not be used with more than one replica in production."
  );
  return new LocalBus();
}

/**
 * Starts the relay server when RELAY_SERVER_PORT is configured (#2298). Returns `undefined`
 * when it is not configured.
 */
export async function startConfiguredRelay(relay: RelayConfig): Promise<RelayServerHandle | undefined> {
  if (relay.serverPort === undefined) return undefined;
  const handle = await startRelayServer(relay.serverPort, relay.serverHost);
  logger.warn("relay server listening", {
    host: relay.serverHost,
    port: handle.port,
    note: "unauthenticated test/dev relay; not a replacement for Redis",
  });
  return handle;
}

async function main(): Promise<void> {
  // Issue #1174: Initialize insurance marketplace with default providers and products
  insuranceMarketplace.initializeDefaults();

  const config = loadConfig();
  // Issue #2299: attestor assignment is checked against this policy.
  quorumPolicyStore.setAssignmentPolicy(config.quorumAssignmentPolicy);
  const relayServer = await startConfiguredRelay(config.relay);
  // A relay client is used only when Redis is not configured: REDIS_URL takes precedence.
  const relayClient =
    !config.redisUrl && config.relay.clientPort !== undefined
      ? { host: config.relay.clientHost, port: config.relay.clientPort }
      : undefined;
  const bus = buildBus(config.redisUrl, relayClient);
  const store = new EventStore(config.indexerDbPath);
  const revocationStore = buildRevocationStore(config.redisUrl);
  const apiRateLimiter = buildApiRateLimiter(config.redisUrl, config.apiRateLimits);
  const apiKeyStore = loadApiKeyStore();
  const rpcClient = buildSorobanRpcClient(config.sorobanRpc.url, config.sorobanRpc.contractId, config.sorobanRpc.keeperSecretKey);
  const paymentStore = buildRecurringPaymentStore(config.redisUrl);
  const searchService = new FacetedSearchService(store);

  const bridge = new Bridge({
    bus,
    store,
    instanceId: config.instanceId,
    pollIntervalMs: config.bridgePollIntervalMs,
    leaderLockTtlMs: config.leaderLockTtlMs,
    costAllocation: config.costAllocation,
    partitionGuard: config.partitionGuard,
    // Issue #2297: the leader dispatches each new loan event to subscribed webhooks.
    onIndexedEvent: createIndexedEventDispatcher({
      dispatch: (event, data) => dispatchEventToSubscribers(event, data),
      onError: (error, event) =>
        logger.error("webhook dispatch failed", { event, error: error instanceof Error ? error.message : String(error) }),
    }),
  });

  const httpServer = createServer((req, res) => {
    // Issue #1231: request-count/error-rate/latency instrumentation, so a canary
    // rollout controller (scripts/canary_deploy.sh) can poll /metrics on a canary
    // instance and compare it against the stable fleet before shifting more traffic.
    const startedAt = Date.now();
    res.on("finish", () => {
      const durationMs = Date.now() - startedAt;
      metrics.incCounter("qc_http_requests_total");
      metrics.incCounter("qc_http_request_duration_ms_sum", durationMs);
      metrics.incCounter("qc_http_request_duration_ms_count");
      if (res.statusCode >= 500) metrics.incCounter("qc_http_request_errors_total");
    });

    // Issue #1744: Idempotency-Key handling for mutating requests.
    withIdempotency(req, res, () => handleHttpRequest(req, res, {
      authSecret: config.authSecret,
      tokenTtlSeconds: config.tokenTtlSeconds,
      costAllocator: bridge.costAllocator,
      partitionGuard: bridge.partitionGuard,
      serviceVersion: config.serviceVersion,
      revocationStore,
      apiRateLimiter,
      apiKeyStore,
      allowPrivateWebhookHosts: config.allowPrivateWebhookHosts,
      rpcClient,
      paymentStore,
      searchService,
      eventStore: store,
    }));
  });

  const loanSocketServer = attachLoanSocketServer({
    httpServer,
    bus,
    store,
    allowedOrigins: config.wsAllowedOrigins,
    authSecret: config.authSecret,
    revocationStore,
    connectionQueueMax: config.connectionQueueMax,
    redisUrl: config.redisUrl,
  });

  const metricsWsServer = attachMetricsWsServer({
    httpServer,
    bus,
    store,
    authSecret: config.authSecret,
    revocationStore,
    connectionQueueMax: config.connectionQueueMax,
    redisUrl: config.redisUrl,
  });

  // Issue #1743: real-time credential status updates.
  const credentialStatusWsServer = attachCredentialStatusWsServer({
    httpServer,
    authSecret: config.authSecret,
    revocationStore,
  });

  bridge.start();

  // Issue #1751: start the periodic region health-check sweep.
  regionHealthChecker.start();

  httpServer.listen(config.port, () => {
    logger.info("broadcast server listening", {
      instance: config.instanceId,
      port: config.port,
      redis: config.redisUrl ? "on" : "off",
    });
  });

  let shuttingDown = false;
  const shutdown = (): void => {
    // A second signal while draining must not start a second sequence.
    if (shuttingDown) return;
    shuttingDown = true;
    void runGracefulShutdown(
      [
        { name: "bridge", run: () => bridge.stop() },
        { name: "region-health-checker", run: () => regionHealthChecker.stop() }, // Issue #1751
        { name: "loan-socket-server", run: () => closeSocketIoServer(loanSocketServer) },
        { name: "metrics-ws-server", run: () => closeWebSocketServer(metricsWsServer) },
        { name: "credential-status-ws-server", run: () => closeWebSocketServer(credentialStatusWsServer) },
        { name: "http-server", run: () => closeHttpServer(httpServer) },
        { name: "pubsub-bus", run: () => bus.close() },
        { name: "revocation-store", run: () => revocationStore.close() },
        { name: "api-rate-limiter", run: () => apiRateLimiter.close() },
        { name: "rpc-client", run: () => rpcClient.close() },
        { name: "payment-store", run: () => paymentStore.close() },
        { name: "idempotency-store", run: () => defaultIdempotencyStore.close() },
      ],
      {
        timeoutMs: config.shutdownTimeoutMs,
        exit: (code) => process.exit(code),
        log: (message, detail) => logger.error(message, detail ? { error: detail } : undefined),
      }
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error("[quorum-credit-broadcast-server] fatal startup error", err);
    process.exit(1);
  });
}
