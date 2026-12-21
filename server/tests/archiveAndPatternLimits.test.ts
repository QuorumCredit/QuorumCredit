import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";

const archival = vi.hoisted(() => ({
  listArchived: vi.fn(() => []),
  getStats: vi.fn(() => ({})),
  runSweepNow: vi.fn(() => 0),
  start: vi.fn(),
}));

vi.mock("../src/credentials/credentialArchival.js", () => ({
  buildCredentialArchivalService: () => archival,
}));

import { handleHttpRequest, type RouteContext } from "../src/http/routes.js";
import { handleSearchRequest } from "../src/http/searchRoutes.js";

function fakeReq(url: string): IncomingMessage {
  return { url, method: "GET", headers: { host: "internal" } } as unknown as IncomingMessage;
}

function fakeRes() {
  const captured = { status: 200, body: "" };
  const res = {
    writeHead(code: number) {
      captured.status = code;
      return res;
    },
    setHeader() {},
    getHeader() {
      return undefined;
    },
    end(body?: string) {
      captured.body = body ?? "";
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

const ctx = {
  authSecret: "test-secret",
  tokenTtlSeconds: 60,
} as unknown as RouteContext;

describe("bounded limit validation on archive and pattern routes (#2329)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const value of ["abc", "-1", "0", "1000000000"]) {
    it(`/credentials/archive rejects limit=${value} with 400`, () => {
      const { res, captured } = fakeRes();
      handleHttpRequest(fakeReq(`/credentials/archive?limit=${value}`), res, ctx);
      expect(captured.status).toBe(400);
      expect(captured.body).toContain("limit");
      expect(archival.listArchived).not.toHaveBeenCalled();
    });

    it(`/api/search/patterns rejects limit=${value} with 400`, () => {
      const getTopSearchPatterns = vi.fn(() => []);
      const { res, captured } = fakeRes();
      handleSearchRequest(
        fakeReq(`/api/search/patterns?limit=${value}`),
        res,
        { searchService: { getTopSearchPatterns } as never }
      );
      expect(captured.status).toBe(400);
      expect(captured.body).toContain("limit");
      expect(getTopSearchPatterns).not.toHaveBeenCalled();
    });
  }

  it("forwards in-range limits and keeps the existing defaults", () => {
    const first = fakeRes();
    handleHttpRequest(fakeReq("/credentials/archive?limit=25"), first.res, ctx);
    expect(first.captured.status).toBe(200);
    expect(archival.listArchived).toHaveBeenCalledWith(expect.objectContaining({ limit: 25 }));

    const second = fakeRes();
    handleHttpRequest(fakeReq("/credentials/archive"), second.res, ctx);
    expect(second.captured.status).toBe(200);
    expect(archival.listArchived).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 50 })
    );

    const getTopSearchPatterns = vi.fn(() => []);
    const searchCtx = { searchService: { getTopSearchPatterns } as never };
    const third = fakeRes();
    handleSearchRequest(fakeReq("/api/search/patterns?limit=100"), third.res, searchCtx);
    expect(third.captured.status).toBe(200);
    expect(getTopSearchPatterns).toHaveBeenLastCalledWith(100);

    const fourth = fakeRes();
    handleSearchRequest(fakeReq("/api/search/patterns"), fourth.res, searchCtx);
    expect(fourth.captured.status).toBe(200);
    expect(getTopSearchPatterns).toHaveBeenLastCalledWith(10);
  });
});
