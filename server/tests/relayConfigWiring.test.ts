import { describe, it, expect, afterEach, vi } from "vitest";
import { loadConfig, loadRelayConfig } from "../src/config.js";
import { buildBus, startConfiguredRelay } from "../src/index.js";
import { LocalBus } from "../src/pubsub/LocalBus.js";
import { RelayBus } from "../src/pubsub/RelayBus.js";
import type { PubSubBus } from "../src/pubsub/PubSubBus.js";
import type { RelayServerHandle } from "../src/pubsub/relayServer.js";

const BASE_ENV = { AUTH_SECRET: "a".repeat(32) };

describe("relay configuration (#2298)", () => {
  it("is disabled when no relay variables are set", () => {
    expect(loadRelayConfig({})).toEqual({
      serverPort: undefined,
      serverHost: "127.0.0.1",
      clientPort: undefined,
      clientHost: "127.0.0.1",
    });
    expect(loadConfig({ ...BASE_ENV }).relay.serverPort).toBeUndefined();
  });

  it("reads the server and client settings from the environment", () => {
    const relay = loadRelayConfig({
      RELAY_SERVER_PORT: "7001",
      RELAY_SERVER_HOST: "10.0.0.5",
      RELAY_PORT: "7002",
      RELAY_HOST: "relay.internal",
    });
    expect(relay).toEqual({
      serverPort: 7001,
      serverHost: "10.0.0.5",
      clientPort: 7002,
      clientHost: "relay.internal",
    });
    expect(loadConfig({ ...BASE_ENV, RELAY_PORT: "7002" }).relay.clientPort).toBe(7002);
  });

  it("ignores ports that are not valid TCP ports", () => {
    expect(loadRelayConfig({ RELAY_SERVER_PORT: "abc" }).serverPort).toBeUndefined();
    expect(loadRelayConfig({ RELAY_SERVER_PORT: "70000" }).serverPort).toBeUndefined();
    expect(loadRelayConfig({ RELAY_PORT: "-1" }).clientPort).toBeUndefined();
    expect(loadRelayConfig({ RELAY_SERVER_PORT: "0" }).serverPort).toBe(0);
  });
});

describe("pub/sub bus selection (#2298)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it("uses an in-process bus when neither Redis nor a relay is configured", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = buildBus(undefined);
    cleanups.push(() => bus.close());
    expect(bus).toBeInstanceOf(LocalBus);
  });

  it("uses the relay client when a relay is configured and Redis is not", () => {
    const bus = buildBus(undefined, { host: "127.0.0.1", port: 9 });
    cleanups.push(() => bus.close());
    expect(bus).toBeInstanceOf(RelayBus);
  });

  it("starts nothing when RELAY_SERVER_PORT is unset", async () => {
    expect(await startConfiguredRelay(loadRelayConfig({}))).toBeUndefined();
  });
});

describe("relay across instances (#2298)", () => {
  let relay: RelayServerHandle | undefined;
  const buses: PubSubBus[] = [];

  afterEach(async () => {
    for (const bus of buses.splice(0)) await bus.close();
    await relay?.close();
    relay = undefined;
  });

  async function waitForValue(read: () => string | undefined, timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error("timed out waiting for relayed message");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("starts the relay from configuration and lets one instance receive another's event", async () => {
    relay = await startConfiguredRelay(loadRelayConfig({ RELAY_SERVER_PORT: "0" }));
    expect(relay).toBeDefined();
    const client = { host: "127.0.0.1", port: relay!.port };

    const instanceA = buildBus(undefined, client);
    const instanceB = buildBus(undefined, client);
    buses.push(instanceA, instanceB);

    let received: string | undefined;
    await instanceB.subscribe("qc:events", (message) => {
      received = message;
    });

    // Pub/sub gives no ordering between a subscribe on one connection and a publish on
    // another, so keep publishing until the subscription is live.
    const publishUntilReceived = async (): Promise<void> => {
      const deadline = Date.now() + 2000;
      while (received === undefined) {
        if (Date.now() > deadline) throw new Error("timed out waiting for relayed message");
        await instanceA.publish("qc:events", JSON.stringify({ eventId: 42 }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await publishUntilReceived();

    expect(JSON.parse(await waitForValue(() => received))).toEqual({ eventId: 42 });
  });

  it("keeps the bridge leader lock exclusive across relayed instances", async () => {
    relay = await startConfiguredRelay(loadRelayConfig({ RELAY_SERVER_PORT: "0" }));
    const client = { host: "127.0.0.1", port: relay!.port };
    const instanceA = buildBus(undefined, client);
    const instanceB = buildBus(undefined, client);
    buses.push(instanceA, instanceB);

    expect(await instanceA.tryAcquireLock("qc:bridge:leader", 5000, "inst-a")).toBe(true);
    expect(await instanceB.tryAcquireLock("qc:bridge:leader", 5000, "inst-b")).toBe(false);
  });
});
