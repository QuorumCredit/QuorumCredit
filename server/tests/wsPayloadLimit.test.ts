import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { deflateRawSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { attachCredentialStatusWsServer } from "../src/ws/credentialStatusWsServer.js";
import { attachMetricsWsServer } from "../src/ws/metricsWsServer.js";
import { DEFAULT_WS_MAX_PAYLOAD_BYTES, resolveMaxPayloadBytes } from "../src/ws/wsPayloadLimit.js";
import { issueToken } from "../src/auth/tokens.js";
import { LocalRevocationStore } from "../src/auth/jtiRevocationStore.js";

// Issue #2293: every WebSocket server must reject oversized inbound frames, including
// compressed frames whose inflated size is large.

const SECRET = "x".repeat(32);
const LIMIT = 1024;
const WS_CLOSE_MESSAGE_TOO_BIG = 1009;

const fakeStore = { getEventsSince: () => [] } as unknown as Parameters<typeof attachMetricsWsServer>[0]["store"];
const fakeBus = {
  subscribe: () => undefined,
  unsubscribe: () => Promise.resolve(),
} as unknown as Parameters<typeof attachMetricsWsServer>[0]["bus"];

function closeCodeOf(ws: WebSocket, payload: () => string): Promise<number> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(-1), 5_000);
    ws.on("open", () => {
      ws.send(payload());
    });
    ws.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.on("error", () => undefined);
  });
}

describe("resolveMaxPayloadBytes (#2293)", () => {
  it("defaults to 64 KiB rather than the ws library's 100 MiB", () => {
    expect(DEFAULT_WS_MAX_PAYLOAD_BYTES).toBe(64 * 1024);
    expect(resolveMaxPayloadBytes(undefined)).toBe(DEFAULT_WS_MAX_PAYLOAD_BYTES);
    expect(resolveMaxPayloadBytes(0)).toBe(DEFAULT_WS_MAX_PAYLOAD_BYTES);
    expect(resolveMaxPayloadBytes(Number.NaN)).toBe(DEFAULT_WS_MAX_PAYLOAD_BYTES);
    expect(resolveMaxPayloadBytes(2048.7)).toBe(2048);
  });
});

describe("credential status socket inbound payload limit (#2293)", () => {
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections?.();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function start(): Promise<number> {
    server = createServer();
    attachCredentialStatusWsServer({
      httpServer: server,
      authSecret: SECRET,
      revocationStore: new LocalRevocationStore(),
      maxPayloadBytes: LIMIT,
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return (server.address() as AddressInfo).port;
  }

  function connect(port: number): WebSocket {
    const { token } = issueToken(SECRET, "payload-test", 300);
    // The client offers permessage-deflate, so the frame is compressed on the wire.
    return new WebSocket(`ws://127.0.0.1:${port}/ws/credentials/status`, ["bearer", `bearer.${token}`], {
      perMessageDeflate: true,
    });
  }

  it("closes the connection with 1009 when a compressed frame inflates past the limit", async () => {
    const port = await start();
    const ws = connect(port);
    // Small on the wire but well past the limit once inflated. The compressed size is
    // asserted below the limit so the rejection can only come from the inflated check.
    const inflated = JSON.stringify({ type: "subscribe", credentialIds: ["a".repeat(256 * 1024)] });
    expect(inflated.length).toBeGreaterThan(LIMIT * 100);
    expect(deflateRawSync(Buffer.from(inflated)).length).toBeLessThan(LIMIT);
    const code = await closeCodeOf(ws, () => inflated);
    expect(code).toBe(WS_CLOSE_MESSAGE_TOO_BIG);
  });

  it("still accepts a normal-sized subscribe frame", async () => {
    const port = await start();
    const ws = connect(port);
    const reply = await new Promise<string>((resolve) => {
      ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", credentialIds: ["cred-1"] })));
      ws.on("message", (data) => {
        resolve(data.toString());
        ws.close();
      });
      ws.on("error", () => resolve("error"));
    });
    expect(JSON.parse(reply).type).not.toBe("error");
  });
});

describe("metrics socket inbound payload limit (#2293)", () => {
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections?.();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("closes the connection with 1009 when an inbound frame exceeds the limit", async () => {
    server = createServer();
    attachMetricsWsServer({
      httpServer: server,
      bus: fakeBus,
      store: fakeStore,
      authSecret: SECRET,
      revocationStore: new LocalRevocationStore(),
      connectionQueueMax: 10,
      maxPayloadBytes: LIMIT,
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const { token } = issueToken(SECRET, "metrics-payload-test", 300);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/metrics`, ["bearer", `bearer.${token}`]);
    const code = await closeCodeOf(ws, () => "x".repeat(LIMIT * 8));
    expect(code).toBe(WS_CLOSE_MESSAGE_TOO_BIG);
  });
});
