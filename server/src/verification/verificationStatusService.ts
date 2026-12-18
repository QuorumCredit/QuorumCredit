/**
 * Live verification path for the credential verification-status endpoint.
 *
 * Wires three modules that were previously exported but never used by a request:
 * - `VerificationFallbackChain` (#1781) decides whether a credential is verified.
 *   The credential store is asked first; if that attestor is unavailable, the
 *   document-evidence attestor answers instead.
 * - `VerificationCache` (#1773) memoizes each result per credential for a short TTL.
 *   Entries are tagged with the credential ID, so a change invalidates them together.
 * - The advisory fraud assessment (#1776) is attached to every response. It never
 *   changes `verified`.
 */

import type { CredentialStore, VerificationRecord } from "../credentials/credentialStore.js";
import type { FraudAssessment } from "./fraudModel.js";
import { VerificationCache, verificationCacheTtlFromEnv } from "./verificationCache.js";
import { VerificationFallbackChain, type Attestor } from "./fallbackChain.js";

export interface VerificationStatusView {
  credentialId: string;
  /** True only when the chain's attestor reports the credential as verified. */
  verified: boolean;
  /** Attestor that produced `verified`. */
  attestorId: string;
  /** True when an attestor other than the primary produced the answer. */
  fallbackUsed: boolean;
  /** Advisory only. `null` until the credential has document verification evidence. */
  fraudRisk: FraudAssessment | null;
  /** Set when the advisory fraud model rates the credential high risk. */
  requiresReview: boolean;
  record: VerificationRecord;
}

export interface VerificationStatusSources {
  credentialStore: Pick<CredentialStore, "getVerification">;
  /** Document-evidence source: true when a non-expired document verification exists. */
  hasValidDocument: (credentialId: string) => boolean;
  /** Latest advisory fraud assessment for a credential, if any. */
  getFraudAssessment: (credentialId: string) => FraudAssessment | undefined;
}

export interface VerificationStatusServiceOptions {
  /** Injected for tests; defaults to a chain over the credential store then document evidence. */
  attestors?: Attestor[];
  cache?: VerificationCache<VerificationStatusView>;
}

export const PRIMARY_ATTESTOR_ID = "credential-store";
export const DOCUMENT_ATTESTOR_ID = "document-evidence";

export function buildDefaultVerificationAttestors(sources: VerificationStatusSources): Attestor[] {
  return [
    {
      id: PRIMARY_ATTESTOR_ID,
      async verify(credentialId: string): Promise<boolean> {
        // Throws if the store cannot be read, which hands the decision to the fallback.
        return sources.credentialStore.getVerification(credentialId)?.verificationStatus === "verified";
      },
    },
    {
      id: DOCUMENT_ATTESTOR_ID,
      async verify(credentialId: string): Promise<boolean> {
        return sources.hasValidDocument(credentialId);
      },
    },
  ];
}

export class VerificationStatusService {
  readonly chain: VerificationFallbackChain;
  readonly cache: VerificationCache<VerificationStatusView>;

  constructor(
    private readonly sources: VerificationStatusSources,
    options: VerificationStatusServiceOptions = {}
  ) {
    const attestors = options.attestors ?? buildDefaultVerificationAttestors(sources);
    this.chain = new VerificationFallbackChain(attestors, { maxAttempts: 2 });
    this.cache =
      options.cache ??
      new VerificationCache<VerificationStatusView>({ ttlMs: verificationCacheTtlFromEnv() });
  }

  /**
   * Returns the status view for a credential that has a verification record, or
   * `undefined` when it has none. `cached` tells the caller whether the cache answered.
   */
  async getStatus(
    credentialId: string
  ): Promise<{ view: VerificationStatusView; cached: boolean } | undefined> {
    const cached = this.cache.get(credentialId);
    if (cached) return { view: cached, cached: true };

    const record = this.sources.credentialStore.getVerification(credentialId);
    if (!record) return undefined;

    const result = await this.chain.verify(credentialId);
    const fraudRisk = this.sources.getFraudAssessment(credentialId) ?? null;
    const view: VerificationStatusView = {
      credentialId,
      verified: result.verified,
      attestorId: result.attestorId,
      fallbackUsed: result.fallbackUsed,
      fraudRisk,
      requiresReview: fraudRisk?.riskLevel === "high",
      record,
    };
    this.cache.set(credentialId, view, [credentialId]);
    return { view, cached: false };
  }

  /** Drop cached results for a credential. Call after any change to its verification evidence. */
  invalidate(credentialId: string): number {
    return this.cache.invalidateTag(credentialId);
  }
}
