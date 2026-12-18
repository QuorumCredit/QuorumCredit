/**
 * Issues #2284–#2287: authentication hardening for the HTTP API.
 *
 * These tests drive the real router over HTTP so the auth wrapper, body parsing
 * and response codes are all exercised together.
 */
import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { handleHttpRequest, type RouteContext } from "../src/http/routes.js";
import { issueToken } from "../src/auth/tokens.js";
import { LocalRevocationStore } from "../src/auth/jtiRevocationStore.js";
import { buildApiKeyStore } from "../src/auth/apiKeyStore.js";
import { createAuthRateLimiter } from "../src/auth/rateLimiter.js";
import { loanCartStore } from "../src/cart/loanCartStore.js";

const SECRET = "hardening-test-secret";

function sha256hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

let server: http.Server;
let baseUrl: string;

function buildContext(): RouteContext {
  return {
    authSecret: SECRET,
    tokenTtlSeconds: 300,
    revocationStore: new LocalRevocationStore(),
    apiKeyStore: buildApiKeyStore(sha256hex("valid-key-1"), {}, { [sha256hex("valid-key-1")]: "operator" }),
    authRateLimiter: createAuthRateLimiter(),
  } as unknown as RouteContext;
}

beforeAll(async () => {
  const ctx = buildContext();
  server = http.createServer((req, res) => handleHttpRequest(req, res, ctx));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function bearer(borrower?: string, role?: string): string {
  return `Bearer ${issueToken(SECRET, "test-subject", 300, borrower, undefined, role).token}`;
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

// ── #2284: loan cart endpoints are bound to the borrower ────────────────────

describe("loan cart submit/abandon require a token for that borrower (#2284)", () => {
  it("refuses submit without a bearer token", async () => {
    const spy = vi.spyOn(loanCartStore, "submitBatch");
    const res = await postJson("/cart/submit", { borrower: "GCART_NOAUTH" });
    expect(res.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses submit with an invalid bearer token", async () => {
    const spy = vi.spyOn(loanCartStore, "submitBatch");
    const res = await postJson(
      "/cart/submit",
      { borrower: "GCART_BADTOKEN" },
      { authorization: "Bearer not.a-valid-token" }
    );
    expect(res.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses submitting another borrower's cart", async () => {
    const spy = vi.spyOn(loanCartStore, "submitBatch");
    const res = await postJson(
      "/cart/submit",
      { borrower: "GCART_VICTIM" },
      { authorization: bearer("GCART_ATTACKER") }
    );
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses a token that carries no borrower claim", async () => {
    const spy = vi.spyOn(loanCartStore, "submitBatch");
    const res = await postJson(
      "/cart/submit",
      { borrower: "GCART_VICTIM2" },
      { authorization: bearer(undefined) }
    );
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("allows submit when the token was issued for the same borrower", async () => {
    const spy = vi.spyOn(loanCartStore, "submitBatch").mockReturnValue([]);
    const res = await postJson(
      "/cart/submit",
      { borrower: "GCART_OWNER" },
      { authorization: bearer("GCART_OWNER") }
    );
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith("GCART_OWNER");
  });

  it("refuses abandoning another borrower's cart", async () => {
    const spy = vi.spyOn(loanCartStore, "abandon");
    const res = await postJson(
      "/cart/abandon",
      { borrower: "GCART_VICTIM3" },
      { authorization: bearer("GCART_ATTACKER") }
    );
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("allows abandon when the token was issued for the same borrower", async () => {
    const spy = vi.spyOn(loanCartStore, "abandon").mockReturnValue(false);
    const res = await postJson(
      "/cart/abandon",
      { borrower: "GCART_OWNER2" },
      { authorization: bearer("GCART_OWNER2") }
    );
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith("GCART_OWNER2");
  });
});
