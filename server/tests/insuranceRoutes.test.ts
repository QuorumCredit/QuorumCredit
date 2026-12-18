import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleHttpRequest } from "../src/http/routes.js";
import { issueToken } from "../src/auth/tokens.js";
import { LocalRevocationStore } from "../src/auth/jtiRevocationStore.js";
import * as insurance from "../src/insurance-marketplace.js";

// Issue #2300: the insurance marketplace is reachable over HTTP and claim decisions are admin-only.
const SECRET = "insurance-route-test-secret";
const TTL = 3600;
const revocationStore = new LocalRevocationStore();

let server: Server;
let baseUrl: string;

function tokenFor(sub: string, opts: { borrower?: string; role?: string } = {}): string {
  return issueToken(SECRET, sub, TTL, opts.borrower, undefined, opts.role).token;
}

async function call(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const BORROWER = tokenFor("GBORROWER_A", { borrower: "GBORROWER_A" });
const OTHER = tokenFor("GBORROWER_B", { borrower: "GBORROWER_B" });
const ADMIN = tokenFor("ops-admin", { role: "admin" });

beforeAll(async () => {
  insurance.initializeDefaults();
  server = createServer((req, res) =>
    handleHttpRequest(req, res, {
      authSecret: SECRET,
      tokenTtlSeconds: TTL,
      revocationStore,
    })
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("insurance marketplace HTTP routes", () => {
  it("rejects requests without a bearer token", async () => {
    const res = await call("POST", "/insurance/quotes", { body: {} });
    expect(res.status).toBe(401);
  });

  it("rejects a forged token", async () => {
    const forged = `${BORROWER.split(".")[0]}.not-a-valid-signature`;
    const res = await call("GET", "/insurance/claims/mine", { token: forged });
    expect(res.status).toBe(401);
  });

  it("returns quotes for a loan, owned by the caller", async () => {
    const res = await call("POST", "/insurance/quotes", {
      token: BORROWER,
      body: { loanId: 9001, loanAmount: 1_000_000, token: "USDC" },
    });
    expect(res.status).toBe(201);
    expect(res.body.quotes.length).toBeGreaterThan(0);
    for (const quote of res.body.quotes) {
      expect(quote.borrower).toBe("GBORROWER_A");
      expect(quote.loanId).toBe(9001);
    }

    const listed = await call("GET", "/insurance/loans/9001/quotes", { token: BORROWER });
    expect(listed.status).toBe(200);
    expect(listed.body.quotes.length).toBe(res.body.quotes.length);

    const one = await call("GET", `/insurance/quotes/${res.body.quotes[0].id}`, { token: BORROWER });
    expect(one.status).toBe(200);
  });

  it("hides another borrower's quotes behind a 404", async () => {
    const created = await call("POST", "/insurance/quotes", {
      token: BORROWER,
      body: { loanId: 9002, loanAmount: 1_000_000, token: "USDC" },
    });
    const quoteId = created.body.quotes[0].id as string;

    expect((await call("GET", `/insurance/quotes/${quoteId}`, { token: OTHER })).status).toBe(404);
    const otherList = await call("GET", "/insurance/loans/9002/quotes", { token: OTHER });
    expect(otherList.status).toBe(200);
    expect(otherList.body.quotes).toEqual([]);
  });

  it("validates quote request bodies", async () => {
    const res = await call("POST", "/insurance/quotes", {
      token: BORROWER,
      body: { loanId: -1, loanAmount: 1000, token: "USDC" },
    });
    expect(res.status).toBe(400);
  });

  it("runs the claim lifecycle: submit, approve, pay", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9003, productId: "product_basic_50", claimAmount: 1000 },
    });
    expect(submitted.status).toBe(201);
    expect(submitted.body.status).toBe("pending");
    expect(submitted.body.borrower).toBe("GBORROWER_A");
    const claimId = submitted.body.id as string;

    const approved = await call("POST", `/insurance/claims/${claimId}/approve`, { token: ADMIN });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("approved");

    const paid = await call("POST", `/insurance/claims/${claimId}/pay`, { token: ADMIN });
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe("paid");

    const mine = await call("GET", "/insurance/claims/mine", { token: BORROWER });
    expect(mine.body.claims.map((c: { id: string }) => c.id)).toContain(claimId);
  });

  it("rejects a claim with a reason", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9004, productId: "product_basic_50", claimAmount: 500 },
    });
    const res = await call("POST", `/insurance/claims/${submitted.body.id}/reject`, {
      token: ADMIN,
      body: { reason: "duplicate claim" },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("rejected");
    expect(res.body.rejectionReason).toBe("duplicate claim");
  });

  it("forbids non-admin claim decisions and leaves the claim pending", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9005, productId: "product_basic_50", claimAmount: 500 },
    });
    const claimId = submitted.body.id as string;

    const asBorrower = await call("POST", `/insurance/claims/${claimId}/approve`, { token: BORROWER });
    expect(asBorrower.status).toBe(403);
    const asReject = await call("POST", `/insurance/claims/${claimId}/reject`, {
      token: BORROWER,
      body: { reason: "nope" },
    });
    expect(asReject.status).toBe(403);
    const asPay = await call("POST", `/insurance/claims/${claimId}/pay`, { token: BORROWER });
    expect(asPay.status).toBe(403);

    expect(insurance.getClaim(claimId)?.status).toBe("pending");
  });

  it("does not let a borrower read another borrower's claim", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9006, productId: "product_basic_50", claimAmount: 500 },
    });
    const claimId = submitted.body.id as string;

    expect((await call("GET", `/insurance/claims/${claimId}`, { token: OTHER })).status).toBe(404);
    expect((await call("GET", `/insurance/claims/${claimId}`, { token: BORROWER })).status).toBe(200);
    expect((await call("GET", `/insurance/claims/${claimId}`, { token: ADMIN })).status).toBe(200);
  });

  it("refuses to pay a claim that has not been approved", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9007, productId: "product_basic_50", claimAmount: 500 },
    });
    const res = await call("POST", `/insurance/claims/${submitted.body.id}/pay`, { token: ADMIN });
    expect(res.status).toBe(409);
  });

  it("refuses to decide a claim twice", async () => {
    const submitted = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9008, productId: "product_basic_50", claimAmount: 500 },
    });
    const claimId = submitted.body.id as string;
    await call("POST", `/insurance/claims/${claimId}/approve`, { token: ADMIN });
    const again = await call("POST", `/insurance/claims/${claimId}/approve`, { token: ADMIN });
    expect(again.status).toBe(409);
  });

  it("returns 422 for a claim above the product's maximum", async () => {
    const res = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9009, productId: "product_basic_50", claimAmount: 9_999_999_999_999 },
    });
    expect(res.status).toBe(422);
  });

  it("returns 404 for an unknown product", async () => {
    const res = await call("POST", "/insurance/claims", {
      token: BORROWER,
      body: { loanId: 9010, productId: "no-such-product", claimAmount: 100 },
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 for unknown paths under /insurance", async () => {
    const res = await call("GET", "/insurance/unknown", { token: BORROWER });
    expect(res.status).toBe(404);
  });
});
