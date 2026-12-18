import { describe, it, expect } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleHttpRequest, defaultVerificationStatusService, type RouteContext } from "../src/http/routes.js";
import { VerificationStatusService } from "../src/verification/verificationStatusService.js";
import { VerificationCache } from "../src/verification/verificationCache.js";
import { credentialStore } from "../src/credentials/credentialStore.js";
import { identityVerificationService } from "../src/credentials/identityVerificationService.js";
import type { Attestor } from "../src/verification/fallbackChain.js";

interface Captured {
  status: number;
  body: any;
}

function getRequest(url: string): IncomingMessage {
  return { url, method: "GET", headers: { host: "internal" } } as unknown as IncomingMessage;
}

/** Runs handleHttpRequest for a GET and resolves once the response has ended. */
function get(url: string, ctx: Partial<RouteContext>): Promise<Captured> {
  return new Promise((resolve) => {
    let status = 200;
    const res = {
      writeHead(code: number) {
        status = code;
        return res;
      },
      setHeader() {},
      getHeader() {
        return undefined;
      },
      end(payload?: string) {
        resolve({ status, body: payload ? JSON.parse(payload) : undefined });
      },
    } as unknown as ServerResponse;
    handleHttpRequest(getRequest(url), res, {
      authSecret: "test-secret",
      tokenTtlSeconds: 60,
      ...ctx,
    } as RouteContext);
  });
}

const FAR_FUTURE = Math.floor(Date.now() / 1000) + 400 * 24 * 60 * 60;

function issueWithVerification(status: "pending" | "verified" | "rejected" = "verified"): string {
  const holder = `holder_${Math.random().toString(36).slice(2)}`;
  const credential = credentialStore.issueCredential(holder, "identity", "issuer_a", FAR_FUTURE, {});
  credentialStore.recordVerification(credential.id, holder, "passport", FAR_FUTURE, status);
  return credential.id;
}

/** A primary attestor that is unreachable, so the chain must fall back. */
const brokenPrimary: Attestor = {
  id: "broken-primary",
  async verify() {
    throw new Error("store unreachable");
  },
};

describe("verification-status route uses the fallback chain, cache and fraud score (#2296)", () => {
  it("answers from the primary attestor and reports the stored verification", async () => {
    const credentialId = issueWithVerification("verified");
    const service = new VerificationStatusService(
      {
        credentialStore,
        hasValidDocument: () => false,
        getFraudAssessment: () => undefined,
      },
      { cache: new VerificationCache({ ttlMs: 60_000 }) }
    );

    const { status, body } = await get(`/credentials/${credentialId}/verification-status`, {
      verificationStatusService: service,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      credentialId,
      verified: true,
      attestorId: "credential-store",
      fallbackUsed: false,
      cached: false,
      verificationStatus: "verified",
    });
  });

  it("falls back to document evidence when the primary attestor is unavailable", async () => {
    const credentialId = issueWithVerification("verified");
    identityVerificationService.verifyDocument(
      credentialId,
      "passport",
      "hash_fallback_1",
      FAR_FUTURE,
      {}
    );
    const service = new VerificationStatusService(
      {
        credentialStore,
        hasValidDocument: (id) => identityVerificationService.isDocumentValid(id),
        getFraudAssessment: (id) => identityVerificationService.getFraudAssessment(id),
      },
      { attestors: [brokenPrimary, { id: "document-evidence", verify: async (id) => identityVerificationService.isDocumentValid(id) }] }
    );

    const { status, body } = await get(`/credentials/${credentialId}/verification-status`, {
      verificationStatusService: service,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({ verified: true, attestorId: "document-evidence", fallbackUsed: true });
  });

  it("returns 503 when every attestor is unavailable", async () => {
    const credentialId = issueWithVerification("verified");
    const service = new VerificationStatusService(
      { credentialStore, hasValidDocument: () => false, getFraudAssessment: () => undefined },
      { attestors: [brokenPrimary] }
    );

    const { status, body } = await get(`/credentials/${credentialId}/verification-status`, {
      verificationStatusService: service,
    });

    expect(status).toBe(503);
    expect(body).toEqual({ error: "verification temporarily unavailable" });
  });

  it("serves repeat lookups from the cache until the credential changes", async () => {
    const credentialId = issueWithVerification("verified");
    const service = new VerificationStatusService(
      { credentialStore, hasValidDocument: () => false, getFraudAssessment: () => undefined },
      { cache: new VerificationCache({ ttlMs: 60_000 }) }
    );
    const ctx = { verificationStatusService: service };

    const first = await get(`/credentials/${credentialId}/verification-status`, ctx);
    const second = await get(`/credentials/${credentialId}/verification-status`, ctx);
    expect(first.body.cached).toBe(false);
    expect(second.body.cached).toBe(true);
    expect(service.cache.stats().hits).toBe(1);

    service.invalidate(credentialId);
    const third = await get(`/credentials/${credentialId}/verification-status`, ctx);
    expect(third.body.cached).toBe(false);
  });

  it("invalidates the process-wide cache when a credential status changes", async () => {
    const credentialId = issueWithVerification("verified");
    const ctx = {};

    const warm = await get(`/credentials/${credentialId}/verification-status`, ctx);
    expect(warm.body.cached).toBe(false);
    const cachedAgain = await get(`/credentials/${credentialId}/verification-status`, ctx);
    expect(cachedAgain.body.cached).toBe(true);

    credentialStore.setCredentialStatus(credentialId, "revoked");

    const afterChange = await get(`/credentials/${credentialId}/verification-status`, ctx);
    expect(afterChange.body.cached).toBe(false);
    expect(afterChange.body.status).toBeUndefined();
  });

  it("attaches the advisory fraud assessment to the response without changing the verdict", async () => {
    const credentialId = issueWithVerification("verified");
    identityVerificationService.verifyDocument(
      credentialId,
      "passport",
      "hash_fraud_1",
      FAR_FUTURE,
      { note: "" }
    );

    const { body } = await get(`/credentials/${credentialId}/verification-status`, {});

    expect(body.fraudRisk).toMatchObject({
      modelVersion: expect.any(String),
      riskLevel: expect.stringMatching(/^(low|medium|high)$/),
      score: expect.any(Number),
    });
    expect(body.requiresReview).toBe(body.fraudRisk.riskLevel === "high");
    expect(body.verified).toBe(true);
  });

  it("returns 404 for a credential with no verification record", async () => {
    const { status, body } = await get(`/credentials/does_not_exist/verification-status`, {});
    expect(status).toBe(404);
    expect(body).toEqual({ error: "verification not found" });
  });

  it("exposes the default service's cache on the shared instance", () => {
    expect(defaultVerificationStatusService.cache).toBeInstanceOf(VerificationCache);
    expect(defaultVerificationStatusService.chain.attestorOrder()).toEqual([
      "credential-store",
      "document-evidence",
    ]);
  });
});
