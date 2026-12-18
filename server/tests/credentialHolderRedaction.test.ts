import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { attachCredentialStatusWsServer } from "../src/ws/credentialStatusWsServer.js";
import { credentialStore } from "../src/credentials/credentialStore.js";
import { issueToken } from "../src/auth/tokens.js";
import { LocalRevocationStore } from "../src/auth/jtiRevocationStore.js";

// Issue #2295: the holder identity on credential status frames is visible only to the
// credential's holder. A non-owner subscriber receives holderId: null.

const SECRET = "x".repeat(32);
const HOLDER = "holder-redaction-owner";
const VERIFIER = "verifier-redaction-9";
const EXPIRES = Math.floor(Date.now() / 1000) + 3600;

interface Frame {
  type: string;
  credentialId?: string;
  state?: { holderId: string | null; status: string } | null;
  changes?: Record<string, unknown>;
}

describe("credential status frames redact holderId for non-owners (#2295)", () => {
  let server: Server | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function start(): Promise<number> {
    server = createServer();
    attachCredentialStatusWsServer({
      httpServer: server,
      authSecret: SECRET,
      revocationStore: new LocalRevocationStore(),
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return (server.address() as AddressInfo).port;
  }

  /** Opens an authenticated socket, subscribes to one credential and collects frames. */
  function subscribe(port: number, subject: string, credentialId: string): { frames: Frame[]; wait: (pred: (f: Frame) => boolean) => Promise<Frame> } {
    const { token } = issueToken(SECRET, subject, 300);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/credentials/status`, ["bearer", `bearer.${token}`]);
    sockets.push(ws);
    const frames: Frame[] = [];
    const waiters: Array<{ pred: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      for (const w of [...waiters]) {
        if (w.pred(frame)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(frame);
        }
      }
    });
    ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", credentialIds: [credentialId] })));
    const wait = (pred: (f: Frame) => boolean) =>
      new Promise<Frame>((resolve, reject) => {
        const existing = frames.find(pred);
        if (existing) return resolve(existing);
        waiters.push({ pred, resolve });
        ws.on("error", reject);
      });
    return { frames, wait };
  }

  it("shows holderId to the holder and hides it from a verifier", async () => {
    const port = await start();
    const credential = credentialStore.issueCredential(HOLDER, "identity", "issuer-redaction", EXPIRES);

    const owner = subscribe(port, HOLDER, credential.id);
    const verifier = subscribe(port, VERIFIER, credential.id);

    const ownerSnapshot = await owner.wait((f) => f.type === "snapshot" && f.credentialId === credential.id);
    const verifierSnapshot = await verifier.wait((f) => f.type === "snapshot" && f.credentialId === credential.id);

    expect(ownerSnapshot.state?.holderId).toBe(HOLDER);
    expect(verifierSnapshot.state?.holderId).toBeNull();
    // Non-holder fields are still delivered to the verifier.
    expect(verifierSnapshot.state?.status).toBe("active");
  });

  it("omits holder identity from status deltas for a verifier", async () => {
    const port = await start();
    const credential = credentialStore.issueCredential(HOLDER, "education", "issuer-redaction", EXPIRES);

    const verifier = subscribe(port, VERIFIER, credential.id);
    await verifier.wait((f) => f.type === "snapshot" && f.credentialId === credential.id);

    credentialStore.setCredentialStatus(credential.id, "suspended");
    const delta = await verifier.wait((f) => f.type === "delta" && f.credentialId === credential.id);

    expect(delta.changes?.status).toBe("suspended");
    expect("holderId" in (delta.changes ?? {})).toBe(false);
  });

  it("lets the holder see the status delta with the same shape as before", async () => {
    const port = await start();
    const credential = credentialStore.issueCredential(HOLDER, "financial", "issuer-redaction", EXPIRES);

    const owner = subscribe(port, HOLDER, credential.id);
    await owner.wait((f) => f.type === "snapshot" && f.credentialId === credential.id);

    credentialStore.setCredentialStatus(credential.id, "revoked");
    const delta = await owner.wait((f) => f.type === "delta" && f.credentialId === credential.id);

    expect(delta.changes?.status).toBe("revoked");
    expect("holderId" in (delta.changes ?? {})).toBe(false);
  });
});
