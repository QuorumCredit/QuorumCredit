import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleHttpRequest } from "../src/http/routes.js";

// Issue #2301: the forecast handlers are reachable through the real request dispatcher.
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) =>
    handleHttpRequest(req, res, { authSecret: "forecast-mount-test-secret", tokenTtlSeconds: 3600 })
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("loan forecast routes mounted in handleHttpRequest", () => {
  it("serves GET /loans/{id}/forecast instead of 404", async () => {
    const res = await fetch(`${baseUrl}/loans/mount-loan-1/forecast`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { loanId: string; accuracy: { sampleCount: number } };
    expect(body.loanId).toBe("mount-loan-1");
    expect(body.accuracy.sampleCount).toBe(0);
  });

  it("honours loan term overrides from the query string", async () => {
    const res = await fetch(`${baseUrl}/loans/mount-loan-2/forecast?principal=5000&termDays=180`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { terms: { principal: number; termDays: number }; loanId: string };
    expect(body.loanId).toBe("mount-loan-2");
    expect(body.terms.principal).toBe(5000);
    expect(body.terms.termDays).toBe(180);
  });

  it("rejects a non-GET request to the forecast path with 405", async () => {
    const res = await fetch(`${baseUrl}/loans/mount-loan-1/forecast`, { method: "DELETE" });
    expect(res.status).toBe(405);
  });

  it("records a forecast accuracy sample via POST /loans/{id}/forecast/accuracy", async () => {
    const post = await fetch(`${baseUrl}/loans/mount-loan-3/forecast/accuracy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentNumber: 1, forecastedAmount: 100, actualAmount: 110 }),
    });
    expect(post.status).toBe(201);

    const get = await fetch(`${baseUrl}/loans/mount-loan-3/forecast`);
    const body = (await get.json()) as { accuracy: { sampleCount: number } };
    expect(body.accuracy.sampleCount).toBe(1);
  });

  it("rejects an accuracy sample with missing fields", async () => {
    const res = await fetch(`${baseUrl}/loans/mount-loan-3/forecast/accuracy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentNumber: 1 }),
    });
    expect(res.status).toBe(400);
  });
});
