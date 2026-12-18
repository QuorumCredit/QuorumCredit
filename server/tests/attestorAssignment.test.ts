import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { issueToken } from "../src/auth/tokens.js";
import { LocalApiRateLimiter } from "../src/auth/apiRateLimiter.js";
import { handleApiV1Request } from "../src/http/apiV1Routes.js";
import { credentialStore } from "../src/credentials/credentialStore.js";
import { AttestorLoadBalancer } from "../src/quorum/attestorLoadBalancer.js";
import { QuorumPolicyStore } from "../src/quorum/quorumPolicy.js";
import { assignAttestors, releaseAttestors } from "../src/quorum/attestorAssignment.js";
import { loadConfig } from "../src/config.js";

const candidate = (attestor: string, capacity: number, reputation = 500, stake = 100_000, region?: string) => ({
  attestor,
  capacity,
  reputation,
  stake,
  ...(region ? { region } : {}),
});

function fresh(policy?: { minMembers: number; minScore: number }) {
  const balancer = new AttestorLoadBalancer();
  const quorum = new QuorumPolicyStore();
  if (policy) quorum.setAssignmentPolicy(policy);
  return { balancer, policy: quorum, deps: { balancer, policy: quorum } };
}

describe("attestor assignment respects capacity (#2299)", () => {
  it("never assigns beyond an attestor's capacity and frees it on release", () => {
    const { balancer, deps } = fresh();
    const candidates = [candidate("a", 1), candidate("b", 1)];

    const first = assignAttestors(candidates, 2, deps);
    expect(first).toMatchObject({ ok: true, attestors: ["a", "b"] });

    const second = assignAttestors(candidates, 1, deps);
    expect(second).toMatchObject({ ok: false, status: 409 });

    expect(releaseAttestors(["a"], { balancer })).toBe(1);
    const third = assignAttestors(candidates, 1, deps);
    expect(third).toMatchObject({ ok: true, attestors: ["a"] });
  });

  it("prefers the least loaded attestor", () => {
    const { deps } = fresh();
    const candidates = [candidate("a", 2), candidate("b", 2)];
    expect(assignAttestors(candidates, 1, deps)).toMatchObject({ ok: true, attestors: ["a"] });
    expect(assignAttestors(candidates, 1, deps)).toMatchObject({ ok: true, attestors: ["b"] });
  });

  it("rejects a count larger than the candidate pool", () => {
    const { deps } = fresh();
    expect(assignAttestors([candidate("a", 5)], 2, deps)).toMatchObject({ ok: false, status: 409 });
  });

  it("releases only attestors it knows about", () => {
    const { balancer } = fresh();
    expect(releaseAttestors(["ghost", 7, "x"], { balancer })).toBe(0);
  });
});

describe("attestor assignment enforces the quorum policy (#2299)", () => {
  it("rejects a slice smaller than the policy minimum and returns the capacity", () => {
    const { balancer, deps } = fresh({ minMembers: 3, minScore: 0 });
    const result = assignAttestors([candidate("a", 1), candidate("b", 1)], 2, deps);
    expect(result).toMatchObject({ ok: false, status: 422 });
    expect(balancer.snapshot().every((load) => load.active === 0)).toBe(true);
  });

  it("rejects a slice whose quorum score is below the policy minimum", () => {
    const { balancer, deps } = fresh({ minMembers: 1, minScore: 50 });
    const weak = [candidate("a", 1, 0, 0), candidate("b", 1, 0, 0)];
    const result = assignAttestors(weak, 2, deps);
    expect(result).toMatchObject({ ok: false, status: 422 });
    expect(balancer.snapshot().every((load) => load.active === 0)).toBe(true);
  });

  it("accepts a slice that meets the policy and reports its score", () => {
    const { deps } = fresh({ minMembers: 2, minScore: 10 });
    const strong = [candidate("a", 1, 900, 900_000, "eu"), candidate("b", 1, 900, 900_000, "us")];
    const result = assignAttestors(strong, 2, deps);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.score).toBeGreaterThanOrEqual(10);
  });
});

describe("attestor assignment input validation (#2299)", () => {
  it.each([
    ["empty candidates", [], 1, "candidates must be a non-empty array"],
    ["count zero", [candidate("a", 1)], 0, "count must be a positive integer"],
    ["count fractional", [candidate("a", 1)], 1.5, "count must be a positive integer"],
    ["zero capacity", [candidate("a", 0)], 1, "needs a positive integer capacity"],
    ["duplicate attestor", [candidate("a", 1), candidate("a", 1)], 1, "duplicate candidate: a"],
    ["missing reputation", [{ attestor: "a", capacity: 1, stake: 1 }], 1, "non-negative reputation"],
  ])("rejects %s with 400", (_label, candidates, count, message) => {
    const result = assignAttestors(candidates, count, fresh().deps);
    expect(result).toEqual({ ok: false, status: 400, error: expect.stringContaining(message) });
  });
});

describe("POST /api/v1/credentials/:id/attestor-assignments (#2299)", () => {
  const AUTH_SECRET = "test-secret-with-at-least-32-characters";
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
      )
    );
  });

  async function startApi(): Promise<{ baseUrl: string; token: string }> {
    const limiter = new LocalApiRateLimiter({ windowMs: 60_000, tiers: { free: 1000, pro: 1000, enterprise: 1000 } });
    const server = createServer((req, res) => {
      handleApiV1Request(req, res, new URL(req.url ?? "/", "http://localhost"), {
        authSecret: AUTH_SECRET,
        apiRateLimiter: limiter,
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      token: issueToken(AUTH_SECRET, "assigner", 60, undefined, "pro").token,
    };
  }

  function post(api: { baseUrl: string; token: string }, path: string, body: unknown) {
    return fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("requires a token", async () => {
    const api = await startApi();
    const res = await fetch(`${api.baseUrl}/api/v1/credentials/x/attestor-assignments`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("returns 404 for an unknown credential", async () => {
    const api = await startApi();
    const res = await post(api, "/api/v1/credentials/no_such_credential/attestor-assignments", {
      candidates: [candidate("api-a", 1)],
      count: 1,
    });
    expect(res.status).toBe(404);
  });

  it("assigns attestors within capacity, then refuses once capacity is used up", async () => {
    const credential = credentialStore.issueCredential("holder_assign", "identity", "issuer_a", 9_999_999_999, {});
    const api = await startApi();
    const path = `/api/v1/credentials/${credential.id}/attestor-assignments`;
    const body = { candidates: [candidate("cap-a", 1), candidate("cap-b", 1)], count: 2 };

    const first = await post(api, path, body);
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ credentialId: credential.id, attestors: ["cap-a", "cap-b"] });

    const second = await post(api, path, body);
    expect(second.status).toBe(409);

    const release = await post(api, "/api/v1/attestor-assignments/release", { attestors: ["cap-a", "cap-b"] });
    expect(release.status).toBe(200);
    expect(await release.json()).toEqual({ released: 2 });

    const third = await post(api, path, body);
    expect(third.status).toBe(201);
  });

  it("rejects a malformed body with 400", async () => {
    const credential = credentialStore.issueCredential("holder_bad", "identity", "issuer_a", 9_999_999_999, {});
    const api = await startApi();
    const res = await post(api, `/api/v1/credentials/${credential.id}/attestor-assignments`, {
      candidates: "not-a-list",
      count: 1,
    });
    expect(res.status).toBe(400);
  });

  it("uses the configured quorum policy", async () => {
    const config = loadConfig({
      AUTH_SECRET: "a".repeat(32),
      QUORUM_MIN_ASSIGNMENT_MEMBERS: "3",
      QUORUM_MIN_ASSIGNMENT_SCORE: "5",
    });
    expect(config.quorumAssignmentPolicy).toEqual({ minMembers: 3, minScore: 5 });
    expect(() => loadConfig({ AUTH_SECRET: "a".repeat(32), QUORUM_MIN_ASSIGNMENT_SCORE: "101" })).toThrow(RangeError);
  });
});
