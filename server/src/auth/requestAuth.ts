/**
 * Shared bearer-token helpers for HTTP route handlers (#2284, #2285).
 *
 * Route handlers in `http/routes.ts` previously had no authentication at all on
 * several mutating and read-only endpoints. These helpers give them one way to
 * verify the caller's `Authorization: Bearer <token>` header.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { verifyToken, type TokenPayload } from "./tokens.js";
import { LocalRevocationStore, type RevocationStore } from "./jtiRevocationStore.js";

/** Used only when a RouteContext is built without a revocation store (tests, local dev). */
const fallbackRevocationStore = new LocalRevocationStore();

export interface BearerAuthContext {
  authSecret: string;
  revocationStore?: RevocationStore;
}

export function resolveRevocationStore(store?: RevocationStore): RevocationStore {
  return store ?? fallbackRevocationStore;
}

export function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

export function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Verify the request's bearer token. On failure this writes the 401 (or 503 when the
 * revocation backend is unreachable) and returns undefined, so callers just return.
 */
export async function authenticateBearer(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: BearerAuthContext
): Promise<TokenPayload | undefined> {
  const token = extractBearerToken(req);
  if (!token) {
    writeJson(res, 401, { error: "bearer token required" });
    return undefined;
  }
  let verified;
  try {
    verified = await verifyToken(ctx.authSecret, token, resolveRevocationStore(ctx.revocationStore));
  } catch {
    writeJson(res, 503, { error: "authentication backend unavailable" });
    return undefined;
  }
  if (!verified.valid) {
    writeJson(res, 401, { error: "invalid or expired bearer token" });
    return undefined;
  }
  return verified.payload;
}
