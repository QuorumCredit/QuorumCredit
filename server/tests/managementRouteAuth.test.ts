import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleHttpRequest, type RouteContext } from "../src/http/routes.js";
import { issueToken } from "../src/auth/tokens.js";
import { logger } from "../src/logging/logger.js";

const SECRET = "management-test-secret";

const ctx = {
  authSecret: SECRET,
  tokenTtlSeconds: 60,
} as unknown as RouteContext;

let server: Server;
let baseUrl: string;

beforeEach(async () => {
  server = createServer((req, res) => {
    void handleHttpRequest(req, res, ctx);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function tokenFor(subject: string, role?: string, secret = SECRET): string {
  return issueToken(secret, subject, 60, undefined, undefined, role).token;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function call(method: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: method === "POST" ? "{}" : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // non-JSON body; keep the raw text
  }
  return { status: res.status, body };
}

/** Every management route, with the method it is protected for. */
const ADMIN_ROUTES: Array<[string, string]> = [
  ["GET", "/auth/tokens/status"],
  ["GET", "/auth/tokens/warnings/recent"],
  ["GET", "/auth/tokens/some-jti/info"],
  ["GET", "/auth/failures/stats"],
  ["GET", "/auth/health"],
  ["POST", "/auth/tokens/cleanup"],
  ["POST", "/auth/revoke"],
  ["POST", "/auth/revoke-subject"],
  ["GET", "/auth/not-yet-a-route"], // deny-by-default for the whole /auth namespace
];

const OPERATOR_ROUTES: Array<[string, string]> = [
  ["POST", "/admin/anonymize"],
  ["GET", "/admin/anonymize/stats"],
  ["POST", "/credentials/archive/sweep"],
  ["POST", "/batch-verification/cancel"],
  ["POST", "/credentials/deduplicate"],
  ["GET", "/credentials/deduplicate/pending"],
  ["POST", "/credentials/deduplicate/group-1/merge"],
  ["GET", "/credentials/deduplicate/stats"],
];

describe("management routes require a bearer token (401 without one)", () => {
  it.each([...ADMIN_ROUTES, ...OPERATOR_ROUTES])("%s %s", async (method, path) => {
    const res = await call(method, path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "bearer token required" });
  });

  it.each([...ADMIN_ROUTES, ...OPERATOR_ROUTES])("%s %s rejects a forged token", async (method, path) => {
    const forged = tokenFor("ops", "admin", "attacker-secret");
    const res = await call(method, path, bearer(forged));
    expect(res.status).toBe(401);
  });
});

describe("role enforcement", () => {
  it.each(ADMIN_ROUTES)("%s %s returns 403 for an operator token", async (method, path) => {
    const res = await call(method, path, bearer(tokenFor("ops", "operator")));
    expect(res.status).toBe(403);
  });

  it.each(OPERATOR_ROUTES)("%s %s returns 403 for a viewer token", async (method, path) => {
    const res = await call(method, path, bearer(tokenFor("reader", "viewer")));
    expect(res.status).toBe(403);
  });

  it("does not grant admin to a token whose subject is named admin but has no role", async () => {
    const res = await call("GET", "/auth/health", bearer(tokenFor("admin")));
    expect(res.status).toBe(403);
  });

  it("lets an admin token reach the admin telemetry routes", async () => {
    const res = await call("GET", "/auth/health", bearer(tokenFor("ops", "admin")));
    expect(res.status).toBe(200);
  });

  it("lets an operator token reach operator routes", async () => {
    const res = await call("GET", "/credentials/deduplicate/stats", bearer(tokenFor("ops", "operator")));
    expect(res.status).toBe(200);
  });

  it("lets an admin token reach operator routes", async () => {
    const res = await call("GET", "/credentials/deduplicate/stats", bearer(tokenFor("ops", "admin")));
    expect(res.status).toBe(200);
  });
});

describe("management gate fails closed and leaves public routes alone", () => {
  it("returns 503 when no auth secret is configured", async () => {
    const unconfigured = {
      authSecret: "",
      tokenTtlSeconds: 60,
    } as unknown as RouteContext;
    const local = createServer((req, res) => {
      void handleHttpRequest(req, res, unconfigured);
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
    const { port } = local.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/auth/health`, {
        headers: bearer(tokenFor("ops", "admin", "")),
      });
      expect(res.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });

  it("still serves the public health check without a token", async () => {
    const res = await call("GET", "/health");
    expect(res.status).toBe(200);
  });
});

describe("mutations by management callers are logged with the caller identity", () => {
  it("logs subject and role for a state-changing management call", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const res = await call("POST", "/auth/tokens/cleanup", bearer(tokenFor("ops-lead", "admin")));
    expect(res.status).toBe(200);
    expect(info).toHaveBeenCalledWith(
      "management route mutation",
      expect.objectContaining({
        method: "POST",
        path: "/auth/tokens/cleanup",
        caller: "ops-lead",
        role: "admin",
      })
    );
  });

  it("does not log read-only management calls", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const res = await call("GET", "/auth/health", bearer(tokenFor("ops-lead", "admin")));
    expect(res.status).toBe(200);
    expect(info).not.toHaveBeenCalledWith("management route mutation", expect.anything());
  });
});
