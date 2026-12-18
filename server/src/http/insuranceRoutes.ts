/**
 * Issue #2300: HTTP surface for the insurance marketplace.
 *
 * Every route requires a bearer token. The token subject (or its borrower
 * claim) is the caller's identity; callers can only read quotes and claims
 * they created. Claim decisions (approve / reject / pay) require the admin role.
 *
 *   POST /insurance/quotes                     request quotes for a loan
 *   GET  /insurance/loans/{loanId}/quotes      caller's quotes for a loan
 *   GET  /insurance/quotes/{quoteId}           one of the caller's quotes
 *   POST /insurance/claims                     submit a claim on a product
 *   GET  /insurance/claims/mine                caller's claims
 *   GET  /insurance/claims/{claimId}           one of the caller's claims (admins: any)
 *   POST /insurance/claims/{claimId}/approve   admin: pending -> approved
 *   POST /insurance/claims/{claimId}/reject    admin: pending -> rejected, body {reason}
 *   POST /insurance/claims/{claimId}/pay       admin: approved -> paid
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import * as insurance from "../insurance-marketplace.js";
import type { InsuranceClaim, InsuranceQuote } from "../types.js";
import { LocalRevocationStore, type RevocationStore } from "../auth/jtiRevocationStore.js";
import { verifyToken, type TokenPayload } from "../auth/tokens.js";
import { readRequestBody, RequestBodyTooLargeError } from "./requestBody.js";

/** Role a token must carry to make claim decisions. */
export const INSURANCE_ADMIN_ROLE = "admin";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_REASON_LENGTH = 500;
const defaultRevocationStore = new LocalRevocationStore();

export interface InsuranceRouteContext {
  authSecret: string;
  revocationStore?: RevocationStore;
}

interface Caller {
  /** Identity used as the borrower on quotes and claims. */
  actor: string;
  isAdmin: boolean;
}

/** Handles every `/insurance/...` request. Always responds exactly once. */
export async function handleInsuranceRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: InsuranceRouteContext
): Promise<void> {
  const caller = await authenticate(req, res, ctx);
  if (!caller) return;

  const path = url.pathname;
  const method = req.method ?? "GET";

  if (path === "/insurance/quotes") {
    return requireMethod(res, method, "POST", () => createQuotes(req, res, caller));
  }

  const loanQuotesMatch = path.match(/^\/insurance\/loans\/([^/]+)\/quotes$/);
  if (loanQuotesMatch) {
    const loanId = parseLoanId(loanQuotesMatch[1]);
    if (loanId === undefined) return sendJson(res, 400, { error: "loanId must be a positive integer" });
    return requireMethod(res, method, "GET", () => {
      const quotes = insurance.getQuotesForLoan(loanId).filter((q) => canSee(caller, q.borrower));
      sendJson(res, 200, { quotes });
    });
  }

  const quoteMatch = path.match(/^\/insurance\/quotes\/([^/]+)$/);
  if (quoteMatch) {
    const quoteId = parseSegment(quoteMatch[1]);
    if (quoteId === undefined) return sendJson(res, 400, { error: "invalid quote ID" });
    return requireMethod(res, method, "GET", () => {
      const quote = insurance.getQuote(quoteId);
      if (!quote || !canSee(caller, quote.borrower)) {
        return sendJson(res, 404, { error: "quote not found" });
      }
      sendJson(res, 200, quote);
    });
  }

  if (path === "/insurance/claims") {
    return requireMethod(res, method, "POST", () => submitClaim(req, res, caller));
  }

  if (path === "/insurance/claims/mine") {
    return requireMethod(res, method, "GET", () => {
      sendJson(res, 200, { claims: insurance.getClaimsForBorrower(caller.actor) });
    });
  }

  const decisionMatch = path.match(/^\/insurance\/claims\/([^/]+)\/(approve|reject|pay)$/);
  if (decisionMatch) {
    const claimId = parseSegment(decisionMatch[1]);
    if (claimId === undefined) return sendJson(res, 400, { error: "invalid claim ID" });
    const action = decisionMatch[2] as "approve" | "reject" | "pay";
    return requireMethod(res, method, "POST", () => decideClaim(req, res, caller, claimId, action));
  }

  const claimMatch = path.match(/^\/insurance\/claims\/([^/]+)$/);
  if (claimMatch) {
    const claimId = parseSegment(claimMatch[1]);
    if (claimId === undefined) return sendJson(res, 400, { error: "invalid claim ID" });
    return requireMethod(res, method, "GET", () => {
      const claim = insurance.getClaim(claimId);
      if (!claim || !canSee(caller, claim.borrower)) {
        return sendJson(res, 404, { error: "claim not found" });
      }
      sendJson(res, 200, claim);
    });
  }

  sendJson(res, 404, { error: "not found" });
}

async function createQuotes(req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<void> {
  const body = await readObjectBody(req, res);
  if (!body) return;
  const loanId = body.loanId;
  const loanAmount = body.loanAmount;
  const token = body.token;
  if (!isPositiveInteger(loanId)) return sendJson(res, 400, { error: "loanId must be a positive integer" });
  if (!isPositiveNumber(loanAmount)) return sendJson(res, 400, { error: "loanAmount must be a positive number" });
  if (typeof token !== "string" || token.length === 0) {
    return sendJson(res, 400, { error: "token must be a non-empty string" });
  }

  const quotes: InsuranceQuote[] = await insurance.generateInsuranceQuotes(
    loanId,
    caller.actor,
    loanAmount,
    token
  );
  sendJson(res, 201, { quotes });
}

async function submitClaim(req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<void> {
  const body = await readObjectBody(req, res);
  if (!body) return;
  const loanId = body.loanId;
  const productId = body.productId;
  const claimAmount = body.claimAmount;
  if (!isPositiveInteger(loanId)) return sendJson(res, 400, { error: "loanId must be a positive integer" });
  if (typeof productId !== "string" || productId.length === 0) {
    return sendJson(res, 400, { error: "productId must be a non-empty string" });
  }
  if (!isPositiveNumber(claimAmount)) return sendJson(res, 400, { error: "claimAmount must be a positive number" });

  try {
    const claim = insurance.submitClaim(loanId, caller.actor, productId, claimAmount);
    sendJson(res, 201, claim);
  } catch (error) {
    const message = error instanceof Error ? error.message : "claim rejected";
    if (message === "Product not found") return sendJson(res, 404, { error: message });
    return sendJson(res, 422, { error: message });
  }
}

async function decideClaim(
  req: IncomingMessage,
  res: ServerResponse,
  caller: Caller,
  claimId: string,
  action: "approve" | "reject" | "pay"
): Promise<void> {
  // Authorization comes before anything else so non-admins learn nothing about claim state.
  if (!caller.isAdmin) return sendJson(res, 403, { error: "admin role required for claim decisions" });

  const existing = insurance.getClaim(claimId);
  if (!existing) return sendJson(res, 404, { error: "claim not found" });

  if (action === "approve" || action === "reject") {
    if (existing.status !== "pending") {
      return sendJson(res, 409, { error: `claim is already ${existing.status}` });
    }
  }

  if (action === "approve") {
    return sendJson(res, 200, insurance.approveClaim(claimId));
  }

  if (action === "reject") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    const reason = body.reason;
    if (typeof reason !== "string" || reason.trim().length === 0 || reason.length > MAX_REASON_LENGTH) {
      return sendJson(res, 400, { error: `reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters` });
    }
    return sendJson(res, 200, insurance.rejectClaim(claimId, reason));
  }

  try {
    const claim: InsuranceClaim = insurance.markClaimAsPaid(claimId);
    return sendJson(res, 200, claim);
  } catch (error) {
    const message = error instanceof Error ? error.message : "payment rejected";
    return sendJson(res, 409, { error: message });
  }
}

async function authenticate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: InsuranceRouteContext
): Promise<Caller | undefined> {
  const token = bearerToken(req);
  if (!token) {
    sendJson(res, 401, { error: "bearer token required" });
    return undefined;
  }
  const verified = await verifyToken(ctx.authSecret, token, ctx.revocationStore ?? defaultRevocationStore);
  if (!verified.valid || !verified.payload.sub) {
    sendJson(res, 401, { error: "invalid or expired bearer token" });
    return undefined;
  }
  return toCaller(verified.payload);
}

function toCaller(payload: TokenPayload): Caller {
  return {
    actor: payload.borrower ?? payload.sub,
    isAdmin: payload.role === INSURANCE_ADMIN_ROLE,
  };
}

/** Admins see everything; everyone else sees only records they own. */
function canSee(caller: Caller, owner: string): boolean {
  return caller.isAdmin || owner === caller.actor;
}

function requireMethod(
  res: ServerResponse,
  method: string,
  allowed: string,
  handler: () => void | Promise<void>
): void | Promise<void> {
  if (method !== allowed) {
    res.setHeader("allow", allowed);
    return sendJson(res, 405, { error: "method not allowed" });
  }
  return handler();
}

async function readObjectBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  let parsed: unknown;
  try {
    const raw = await readRequestBody(req, MAX_BODY_BYTES);
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      sendJson(res, 413, { error: "request body is too large" });
    } else {
      sendJson(res, 400, { error: "request body must be valid JSON" });
    }
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "request body must be a JSON object" });
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

function parseLoanId(raw: string | undefined): number | undefined {
  const segment = parseSegment(raw);
  if (segment === undefined || !/^\d+$/.test(segment)) return undefined;
  const value = Number(segment);
  return isPositiveInteger(value) ? value : undefined;
}

function parseSegment(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  return header.match(/^Bearer\s+(\S+)$/i)?.[1];
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
