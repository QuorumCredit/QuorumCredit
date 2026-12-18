import { describe, expect, it } from "vitest";
import { IdentityVerificationService } from "../src/credentials/identityVerificationService.js";

// Issue #2289: challenge ids must be unguessable and must not collide across instances.

const CHALLENGE_ID = /^ch_[A-Za-z0-9_-]{32}$/;

describe("challenge ids", () => {
  it("are random tokens with no counter or timestamp in them", () => {
    const svc = new IdentityVerificationService();
    const challenge = svc.createChallenge("cred-1", "holder-1", "document_reupload");
    expect(challenge.challengeId).toMatch(CHALLENGE_ID);
    expect(challenge.challengeId).not.toMatch(/^ch_\d+_/);
  });

  it("do not collide or share a pattern across separate instances", () => {
    const a = new IdentityVerificationService();
    const b = new IdentityVerificationService();
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) {
      ids.add(a.createChallenge("cred-a", "holder-a", "document_reupload").challengeId);
      ids.add(b.createChallenge("cred-b", "holder-b", "document_reupload").challengeId);
    }
    expect(ids.size).toBe(400);
  });

  it("are not resolvable from another instance", () => {
    const a = new IdentityVerificationService();
    const b = new IdentityVerificationService();
    const { challengeId } = a.createChallenge("cred-a", "holder-a", "document_reupload");
    expect(b.getChallenge(challengeId)).toBeUndefined();
    expect(a.getChallenge(challengeId)?.challengeId).toBe(challengeId);
  });

  it("are not stored in the map as plaintext keys", () => {
    const svc = new IdentityVerificationService();
    const { challengeId } = svc.createChallenge("cred-1", "holder-1", "document_reupload");
    const keys = [...(svc as unknown as { verificationChallenges: Map<string, unknown> }).verificationChallenges.keys()];
    expect(keys).toHaveLength(1);
    expect(keys).not.toContain(challengeId);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("can still be completed with the id returned to the caller", () => {
    const svc = new IdentityVerificationService();
    const { challengeId } = svc.createChallenge("cred-1", "holder-1", "document_reupload");
    const done = svc.completeChallenge(challengeId, true);
    expect(done?.status).toBe("passed");
    expect(svc.completeChallenge("ch_unknown", true)).toBeUndefined();
  });
});
