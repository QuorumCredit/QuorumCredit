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
import { apiKeySubject, issueToken, verifyToken } from "../src/auth/tokens.js";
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

const OPERATOR_KEY = "operator-key-1";
const PLAIN_KEY = "plain-key-1";

function buildContext(): RouteContext {
  const operatorHash = sha256hex(OPERATOR_KEY);
  const plainHash = sha256hex(PLAIN_KEY);
  return {
    authSecret: SECRET,
    tokenTtlSeconds: 300,
    revocationStore: new LocalRevocationStore(),
    apiKeyStore: buildApiKeyStore(`${operatorHash},${plainHash}`, {}, { [operatorHash]: "operator" }),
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

// ── #2285: operational and reporting routes require an operator ────────────

const OPERATOR_ROUTES: Array<[string, string]> = [
  ["GET", "/costs/report"],
  ["GET", "/costs/report/monthly"],
  ["GET", "/audit-report/view"],
  ["GET", "/audit-report/history"],
  ["GET", "/audit-report/schedule/list"],
  ["GET", "/analytics/metrics"],
  ["GET", "/exports/stats"],
  ["GET", "/notifications/stats"],
  ["GET", "/health/dashboard"],
  ["GET", "/health/dashboard/alerts"],
  ["POST", "/health/dashboard/check"],
  ["GET", "/circuit-breaker/snapshot"],
  ["GET", "/circuit-breaker/rpc"],
  ["POST", "/circuit-breaker/rpc/reset"],
  ["GET", "/regions/local"],
  ["GET", "/transforms"],
  ["POST", "/transforms/preview"],
  ["GET", "/field-aliases"],
  ["GET", "/auth/tokens/status"],
  ["GET", "/auth/tokens/warnings/recent"],
  ["POST", "/auth/tokens/cleanup"],
];

async function call(method: string, path: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: method === "POST" ? { "content-type": "application/json", ...headers } : headers,
    body: method === "POST" ? "{}" : undefined,
  });
}

describe("operational routes require an operator credential (#2285)", () => {
  it.each(OPERATOR_ROUTES)("%s %s refuses an anonymous caller", async (method, path) => {
    const res = await call(method, path);
    expect(res.status).toBe(401);
  });

  it.each(OPERATOR_ROUTES)("%s %s refuses a valid token without an operator role", async (method, path) => {
    const res = await call(method, path, { authorization: bearer(undefined, "viewer") });
    expect(res.status).toBe(403);
  });

  it.each(OPERATOR_ROUTES)("%s %s refuses an X-Api-Key without an operator role", async (method, path) => {
    const res = await call(method, path, { "x-api-key": PLAIN_KEY });
    // /auth/* management routes accept only a signed bearer token (#2281), so an API key is unauthenticated there.
    expect(res.status).toBe(path.startsWith("/auth/") ? 401 : 403);
  });

  it("refuses an unknown X-Api-Key", async () => {
    const res = await call("GET", "/exports/stats", { "x-api-key": "nope" });
    expect(res.status).toBe(401);
  });

  it("serves an operator bearer token", async () => {
    const res = await call("GET", "/circuit-breaker/snapshot", { authorization: bearer(undefined, "operator") });
    expect(res.status).toBe(200);
  });

  it("serves an operator X-Api-Key", async () => {
    const res = await call("GET", "/circuit-breaker/snapshot", { "x-api-key": OPERATOR_KEY });
    expect(res.status).toBe(200);
  });

  it("does not gate the documented public regions routes", async () => {
    const list = await call("GET", "/regions");
    const health = await call("GET", "/regions/health");
    expect(list.status).toBe(200);
    expect(health.status).toBe(200);
  });
});

// ── #2286: bearer tokens never embed the raw API key ───────────────────────

function decodePayload(token: string): { sub: string; role?: string } {
  const [encoded] = token.split(".");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

async function issueViaApi(apiKey: string): Promise<{ token: string; raw: string }> {
  const res = await postJson("/api/auth/token", { apiKey });
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { token: JSON.parse(raw).token as string, raw };
}

describe("bearer tokens do not embed the API key (#2286)", () => {
  it("the decoded token and the response body contain no trace of the raw key", async () => {
    const { token, raw } = await issueViaApi(OPERATOR_KEY);
    expect(decodePayload(token).sub).not.toContain(OPERATOR_KEY);
    expect(raw).not.toContain(OPERATOR_KEY);
    expect(Buffer.from(token.split(".")[0], "base64url").toString("utf8")).not.toContain(OPERATOR_KEY);
  });

  it("uses a keyed identifier as the subject", async () => {
    const { token } = await issueViaApi(OPERATOR_KEY);
    expect(decodePayload(token).sub).toBe(apiKeySubject(SECRET, OPERATOR_KEY));
    expect(decodePayload(token).sub).toMatch(/^key_[0-9a-f]{64}$/);
  });

  it("gives the same subject for the same key and a different one for another key", () => {
    expect(apiKeySubject(SECRET, OPERATOR_KEY)).toBe(apiKeySubject(SECRET, OPERATOR_KEY));
    expect(apiKeySubject(SECRET, OPERATOR_KEY)).not.toBe(apiKeySubject(SECRET, PLAIN_KEY));
  });

  it("does not let the subject be recomputed without the auth secret", () => {
    expect(apiKeySubject("another-secret", OPERATOR_KEY)).not.toBe(apiKeySubject(SECRET, OPERATOR_KEY));
  });

  it("issued tokens still verify and keep the operator role", async () => {
    const { token } = await issueViaApi(OPERATOR_KEY);
    const result = await verifyToken(SECRET, token, new LocalRevocationStore());
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.payload.role).toBe("operator");
  });
});

// ── #2287: the token monitor never retains or returns raw keys ─────────────

import { tokenExpirationMonitor } from "../src/auth/tokenExpirationMonitor.js";

describe("token expiration monitor holds no raw keys (#2287)", () => {
  it("omits subjects from registered-token and token-info responses", () => {
    const now = Date.now();
    const registered = tokenExpirationMonitor.registerToken("jti-2287-a", now + 3_600_000, "key_abc", now);
    expect(registered).not.toHaveProperty("subject");
    const info = tokenExpirationMonitor.getTokenInfo("jti-2287-a");
    expect(info).toBeDefined();
    expect(info).not.toHaveProperty("subject");
  });

  it("omits subjects from expiring-token status", () => {
    const now = Date.now();
    tokenExpirationMonitor.registerToken("jti-2287-soon", now + 60_000, "key_soonsubject", now);
    const status = tokenExpirationMonitor.getExpirationStatus();
    const soon = status.expiringTokens.find((t) => t.jti === "jti-2287-soon");
    expect(soon).toBeDefined();
    expect(soon).not.toHaveProperty("subject");
    expect(JSON.stringify(status)).not.toContain("key_soonsubject");
  });

  it("does not keep the attempted credential for failed authentications", () => {
    tokenExpirationMonitor.recordFailure("invalid_key", "10.2.3.4");
    const failures = tokenExpirationMonitor.getRecentFailures("10.2.3.4");
    expect(failures.length).toBeGreaterThan(0);
    for (const f of failures) expect(f).not.toHaveProperty("subject");
  });
});

describe("token monitor HTTP responses never expose keys (#2287)", () => {
  it("a failed login does not echo the attempted key into monitor output", async () => {
    const guess = "attempted-guess-should-not-leak-9f3";
    const failed = await postJson("/api/auth/token", { apiKey: guess });
    expect(failed.status).toBe(401);

    const status = await fetch(`${baseUrl}/auth/tokens/status`, {
      headers: { authorization: bearer(undefined, "admin") },
    });
    expect(status.status).toBe(200);
    expect(await status.text()).not.toContain(guess);
  });

  it("status and token info omit the subject and never contain the raw key", async () => {
    const issued = await postJson("/api/auth/token", { apiKey: OPERATOR_KEY });
    expect(issued.status).toBe(200);
    const { jti } = (await issued.json()) as { jti: string };
    const subject = apiKeySubject(SECRET, OPERATOR_KEY);

    // /auth/* routes are admin-only (#2281), so these reads use an admin token.
    const admin = { authorization: bearer(undefined, "admin") };
    const info = await fetch(`${baseUrl}/auth/tokens/${jti}/info`, { headers: admin });
    expect(info.status).toBe(200);
    const infoText = await info.text();
    expect(infoText).not.toContain("subject");
    expect(infoText).not.toContain(subject);
    expect(infoText).not.toContain(OPERATOR_KEY);

    const status = await fetch(`${baseUrl}/auth/tokens/status`, { headers: admin });
    const statusText = await status.text();
    expect(statusText).not.toContain(subject);
    expect(statusText).not.toContain(OPERATOR_KEY);
  });
});
