import type { IncomingMessage, ServerResponse } from "node:http";
import { logger } from "../logging/logger.js";
import { LocalRevocationStore, type RevocationStore } from "./jtiRevocationStore.js";
import { verifyToken } from "./tokens.js";

/**
 * Roles that may call management routes.
 *
 * - `operator`: may run operational or destructive maintenance actions.
 * - `admin`: may also manage tokens and read token/failure telemetry. Admin
 *   satisfies every operator requirement.
 *
 * Roles come only from the signed `role` claim of a bearer token. A subject
 * name (such as "admin") never grants a role.
 */
export type ManagementRole = "operator" | "admin";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Returns the role a request needs, or `null` when the route is not a
 * management route. Matching is by path namespace where possible, so a new
 * route added under a gated namespace is protected by default.
 */
export function requiredManagementRole(
  method: string | undefined,
  pathname: string
): ManagementRole | null {
  // Token revocation, token monitoring and failure statistics: admin only,
  // for every method and every path, including paths that do not exist yet.
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return "admin";

  if (pathname === "/admin" || pathname.startsWith("/admin/")) return "operator";

  if (pathname === "/credentials/deduplicate" || pathname.startsWith("/credentials/deduplicate/")) {
    return "operator";
  }

  if (method === "POST" && pathname === "/credentials/archive/sweep") return "operator";

  if (method === "POST" && pathname === "/batch-verification/cancel") return "operator";

  return null;
}

export interface ManagementCaller {
  subject: string;
  role: ManagementRole | string;
}

export interface ManagementAuthOptions {
  authSecret: string;
  revocationStore?: RevocationStore;
  required: ManagementRole;
}

const defaultRevocationStore = new LocalRevocationStore();

function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers["authorization"];
  if (!authHeader || typeof authHeader !== "string") return undefined;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Verifies the bearer token and checks its role. Writes the 401/403/503
 * response itself and returns `null` when the request must not proceed.
 *
 * Fails closed: with no configured secret nothing is authorized.
 */
export async function authorizeManagementRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ManagementAuthOptions
): Promise<ManagementCaller | null> {
  if (!options.authSecret) {
    sendJson(res, 503, { error: "management authentication is not configured on this instance" });
    return null;
  }

  const token = extractBearerToken(req);
  if (!token) {
    sendJson(res, 401, { error: "bearer token required" });
    return null;
  }

  const verified = await verifyToken(
    options.authSecret,
    token,
    options.revocationStore ?? defaultRevocationStore
  );
  if (!verified.valid || !verified.payload.sub) {
    sendJson(res, 401, { error: "invalid or expired bearer token" });
    return null;
  }

  const role = verified.payload.role;
  const allowed =
    options.required === "admin"
      ? role === "admin"
      : role === "operator" || role === "admin";
  if (!allowed) {
    sendJson(res, 403, { error: `${options.required} role required` });
    return null;
  }

  return { subject: verified.payload.sub, role: role as string };
}

/** Writes one structured log line for every state-changing management call. */
export function logManagementMutation(
  method: string | undefined,
  pathname: string,
  caller: ManagementCaller
): void {
  if (method === undefined || SAFE_METHODS.has(method)) return;
  logger.info("management route mutation", {
    method,
    path: pathname,
    caller: caller.subject,
    role: caller.role,
  });
}
