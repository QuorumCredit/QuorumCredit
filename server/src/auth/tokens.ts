/**
 * Issue #1292: JTI-based token revocation.
 *
 * Every issued token carries a `jti` (JWT ID) claim — a random 128-bit
 * hex string. `verifyToken` requires a RevocationStore and checks the
 * denylist before accepting the token.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RevocationStore } from "./jtiRevocationStore.js";

export interface TokenPayload {
  sub: string;
  borrower?: string;
  tier?: "free" | "pro" | "enterprise";
  role?: string;
  iat: number;
  exp: number;
  /** Issue #1292: unique token identifier for targeted revocation. */
  jti: string;
}

export interface IssuedToken {
  token: string;
  expiresAt: number;
  /** The JTI embedded in this token (use to revoke it individually). */
  jti: string;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/**
 * Issue #2286: the token `sub` for an API key. The raw key never appears in a token
 * (tokens are base64-readable by anyone who sees them in logs or proxies). The
 * identifier is an HMAC keyed with the auth secret, so it is stable per key for
 * rate limiting, revocation and ownership, but cannot be reversed or recomputed
 * without the secret.
 */
export function apiKeySubject(secret: string, apiKey: string): string {
  return `key_${createHmac("sha256", secret).update(`api-key-subject:${apiKey}`).digest("hex")}`;
}

/** Generate a cryptographically-random JTI (128-bit hex string). */
function generateJti(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Issue a short-lived, HMAC-signed bearer token with a `jti` claim.
 *
 * Not a general JWT implementation — header-less, single-purpose, sufficient
 * for authenticating dashboard socket connections without an external library.
 */
export function issueToken(
  secret: string,
  subject: string,
  ttlSeconds: number,
  borrower?: string,
  tier?: TokenPayload["tier"],
  role?: string
): IssuedToken {
  const now = Math.floor(Date.now() / 1000);
  const jti = generateJti();
  const payload: TokenPayload = {
    sub: subject,
    borrower,
    tier,
    ...(role !== undefined ? { role } : {}),
    iat: now,
    exp: now + ttlSeconds,
    jti,
  };
  const encodedPayload = base64url(JSON.stringify(payload));
  const signature = sign(secret, encodedPayload);
  return {
    token: `${encodedPayload}.${signature}`,
    expiresAt: payload.exp * 1000,
    jti,
  };
}

export type VerifyResult =
  | { valid: true; payload: TokenPayload }
  | { valid: false; reason: "malformed" | "bad_signature" | "expired" | "revoked" };

/**
 * Verify a token's signature and expiry.
 *
 * When `revocationStore` is provided, the JTI denylist is consulted after
 * signature verification — a revoked token is rejected with reason `"revoked"`.
 *
 * Verification is async because revocation-store checks may use Redis.
 */
export async function verifyToken(
  secret: string,
  token: string,
  revocationStore: RevocationStore
): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 2) return { valid: false, reason: "malformed" };
  const [encodedPayload, signature] = parts;
  const expected = sign(secret, encodedPayload);

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "bad_signature" };
  }

  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "malformed" };
  }

  if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) {
    return { valid: false, reason: "expired" };
  }
  if (typeof payload.jti !== "string" || payload.jti.length === 0) {
    return { valid: false, reason: "malformed" };
  }

  // Async denylist check.
  return checkRevocation(revocationStore, payload);
}

async function checkRevocation(
  store: RevocationStore,
  payload: TokenPayload
): Promise<VerifyResult> {
  // Check per-JTI revocation.
  if (payload.jti) {
    if (await store.isRevoked(payload.jti)) {
      return { valid: false, reason: "revoked" };
    }
  }

  // Check subject-level revocation (revokeAllForSubject) — part of the
  // RevocationStore interface, so this covers both Local and Redis stores,
  // including tokens whose JTI was never individually revoke()'d.
  if (payload.sub && payload.iat) {
    if (await store.isSubjectRevokedBefore(payload.sub, payload.iat)) {
      return { valid: false, reason: "revoked" };
    }
  }

  return { valid: true, payload };
}

/** True when the token is valid but will expire within `windowMs`. */
export function isExpiringSoon(payload: TokenPayload, windowMs: number): boolean {
  return payload.exp * 1000 - Date.now() < windowMs;
}
