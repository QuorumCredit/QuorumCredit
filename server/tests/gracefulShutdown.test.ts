import { createServer, get as httpGet, Agent } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  closeHttpServer,
  closeWebSocketServer,
  runGracefulShutdown,
} from "../src/shutdown.js";

// Issue #2288: SIGTERM with open sockets must exit within the deadline.

const openServers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const s of openServers.splice(0)) s.close();
});

function quietOptions(timeoutMs: number, exit: (code: number) => void) {
  return { timeoutMs, exit, log: () => undefined };
}

describe("runGracefulShutdown", () => {
  it("runs every step in order and exits 0 when all succeed", async () => {
    const order: string[] = [];
    let exitCode: number | undefined;
    await runGracefulShutdown(
      [
        { name: "a", run: () => order.push("a") },
        { name: "b", run: async () => void order.push("b") },
      ],
      quietOptions(1000, (code) => (exitCode = code))
    );
    expect(order).toEqual(["a", "b"]);
    expect(exitCode).toBe(0);
  });

  it("keeps running later steps after one rejects, then exits 1", async () => {
    const ran: string[] = [];
    const logged: string[] = [];
    let exitCode: number | undefined;
    await runGracefulShutdown(
      [
        {
          name: "broken",
          run: () => {
            throw new Error("boom");
          },
        },
        { name: "after", run: () => void ran.push("after") },
      ],
      {
        timeoutMs: 1000,
        exit: (code) => (exitCode = code),
        log: (message) => logged.push(message),
      }
    );
    expect(ran).toEqual(["after"]);
    expect(logged).toEqual(["shutdown step failed: broken"]);
    expect(exitCode).toBe(1);
  });

  it("forces exit within the deadline when a step never settles", async () => {
    let exitCode: number | undefined;
    const started = Date.now();
    await runGracefulShutdown(
      [{ name: "stuck", run: () => new Promise<void>(() => undefined) }],
      quietOptions(50, (code) => (exitCode = code))
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(exitCode).toBe(1);
  });
});

describe("closeWebSocketServer", () => {
  it("terminates an open client so the process is not held by it", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true });
    http.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    openServers.push({ close: () => http.close() });
    const { port } = http.address() as AddressInfo;

    const client = new WebSocket(`ws://127.0.0.1:${port}/`);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    const clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));

    await closeWebSocketServer(wss);
    await clientClosed;
    expect(client.readyState).toBe(WebSocket.CLOSED);
    await closeHttpServer(http);
  });
});

describe("closeHttpServer", () => {
  it("resolves promptly even with an open keep-alive socket", async () => {
    const http = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;

    // Keep-alive agent holds the socket open after the response completes.
    const agent = new Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, agent, path: "/" }, (res) => {
        res.resume();
        res.on("end", () => resolve());
      }).on("error", reject);
    });

    const started = Date.now();
    await closeHttpServer(http);
    expect(Date.now() - started).toBeLessThan(1000);
    agent.destroy();
  });

  it("treats an already-closed server as success", async () => {
    const http = createServer();
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    await closeHttpServer(http);
    await expect(closeHttpServer(http)).resolves.toBeUndefined();
  });
});
