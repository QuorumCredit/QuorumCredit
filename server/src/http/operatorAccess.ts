/**
 * Issue #2285: operator authentication for operational and reporting routes.
 *
 * These routes expose cost, audit, analytics, health, and internal-state data, and
 * several of them can also change state (circuit-breaker reset, health checks,
 * token cleanup). They must not be readable by anonymous callers.
 *
 * Access decisions
 * ----------------
 * Public (no credentials, intentional):
 *   - GET /regions        region list, so clients can discover failover targets
 *   - GET /regions/health per-region availability summary used for client routing
 *
 * Operator only (bearer token or X-Api-Key whose role is in OPERATOR_ROLES):
 *   - GET  /costs/report, GET /costs/report/monthly
 *   - GET  /audit-report/view, GET /audit-report/history, GET /audit-report/schedule/list
 *   - GET  /analytics/metrics
 *   - GET  /exports/stats
 *   - GET  /notifications/stats
 *   - ANY  /health/dashboard and everything under it (includes POST .../check)
 *   - GET  /circuit-breaker/snapshot, GET /circuit-breaker/:service,
 *          POST /circuit-breaker/:service/reset
 *   - GET  /regions/:id (region config and health detail)
 *   - ANY  /transforms and everything under it (includes POST /transforms/preview)
 *   - GET  /field-aliases
 *   - GET  /auth/tokens/status, GET /auth/tokens/:jti/info,
 *          GET /auth/tokens/:jti/warning, GET /auth/tokens/warnings/recent,
 *          POST /auth/tokens/cleanup
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadApiKeyStore, type ApiKeyStore } from "../auth/apiKeyStore.js";
import { authenticateBearer, extractBearerToken, writeJson, type BearerAuthContext } from "../auth/requestAuth.js";

/** Roles that may call operator routes. Tokens and API keys carry these as `role`. */
export const OPERATOR_ROLES: ReadonlySet<string> = new Set(["operator", "admin"]);

const PUBLIC_EXACT = new Set(["/regions", "/regions/health"]);

/** True when the request targets an operator-only route. */
export function isOperatorRoute(method: string, pathname: string): boolean {
  const m = method.toUpperCase();

  if (m === "GET") {
    if (
      pathname === "/costs/report" ||
      pathname === "/costs/report/monthly" ||
      pathname === "/audit-report/view" ||
      pathname === "/audit-report/history" ||
      pathname === "/audit-report/schedule/list" ||
      pathname === "/analytics/metrics" ||
      pathname === "/exports/stats" ||
      pathname === "/notifications/stats" ||
      pathname === "/circuit-breaker/snapshot" ||
      pathname === "/field-aliases" ||
      pathname === "/auth/tokens/status" ||
      pathname === "/auth/tokens/warnings/recent"
    ) {
      return true;
    }
    if (/^\/circuit-breaker\/[^/]+$/.test(pathname)) return true;
    if (/^\/auth\/tokens\/[^/]+\/(info|warning)$/.test(pathname)) return true;
  }

  if (m === "POST" && pathname === "/auth/tokens/cleanup") return true;
  if (m === "POST" && /^\/circuit-breaker\/[^/]+\/reset$/.test(pathname)) return true;

  if (pathname === "/health/dashboard" || pathname.startsWith("/health/dashboard/")) return true;
  if (pathname === "/transforms" || pathname.startsWith("/transforms/")) return true;
  if (pathname === "/field-aliases" || pathname.startsWith("/field-aliases/")) return true;

  if (m === "GET" && pathname.startsWith("/regions/") && !PUBLIC_EXACT.has(pathname)) return true;

  return false;
}

function roleAllowed(role: string | undefined): boolean {
  return role !== undefined && OPERATOR_ROLES.has(role);
}

/**
 * Authorise an operator request. Writes the refusal (401 for missing or invalid
 * credentials, 403 for a valid non-operator caller) and returns false, or returns
 * true when the caller holds an operator role.
 */
export async function authorizeOperator(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: BearerAuthContext & { apiKeyStore?: ApiKeyStore }
): Promise<boolean> {
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.length > 0) {
    const store = ctx.apiKeyStore ?? loadApiKeyStore();
    if (!store.isValid(apiKey)) {
      writeJson(res, 401, { error: "invalid API key" });
      return false;
    }
    if (!roleAllowed(store.getRole?.(apiKey))) {
      writeJson(res, 403, { error: "operator role required" });
      return false;
    }
    return true;
  }

  if (!extractBearerToken(req)) {
    writeJson(res, 401, { error: "operator credentials required" });
    return false;
  }
  const payload = await authenticateBearer(req, res, ctx);
  if (!payload) return false;
  if (!roleAllowed(payload.role)) {
    writeJson(res, 403, { error: "operator role required" });
    return false;
  }
  return true;
}
