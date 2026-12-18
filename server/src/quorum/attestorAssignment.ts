/**
 * Attestor assignment for verification work (#2299).
 *
 * Every assignment goes through `attestorLoadBalancer` (capacity and load) and is then
 * checked against `quorumPolicyStore` (minimum size and quorum score). If the policy
 * rejects the chosen slice, its capacity is released again, so a rejected request leaves
 * no load behind.
 *
 * Load and assignment state live in this process. Multi-instance deployments need a
 * shared store before assignment capacity is enforced across replicas.
 */

import {
  attestorLoadBalancer,
  AttestorLoadBalancer,
} from "./attestorLoadBalancer.js";
import {
  quorumPolicyStore,
  QuorumPolicyStore,
  type QuorumSliceMember,
} from "./quorumPolicy.js";

export interface AssignmentCandidate extends QuorumSliceMember {
  /** Concurrent assignments this attestor can take. */
  capacity: number;
}

export type AssignmentResult =
  | { ok: true; attestors: string[]; score: number }
  | { ok: false; status: 400 | 409 | 422; error: string };

export interface AssignmentDeps {
  balancer?: AttestorLoadBalancer;
  policy?: QuorumPolicyStore;
}

const MAX_CANDIDATES = 500;

type ParsedInput =
  | { ok: true; candidates: AssignmentCandidate[]; count: number }
  | { ok: false; error: string };

function parseInput(candidatesRaw: unknown, countRaw: unknown): ParsedInput {
  if (!Array.isArray(candidatesRaw) || candidatesRaw.length === 0) {
    return { ok: false, error: "candidates must be a non-empty array" };
  }
  if (candidatesRaw.length > MAX_CANDIDATES) {
    return { ok: false, error: `candidates may hold at most ${MAX_CANDIDATES} entries` };
  }
  if (!Number.isInteger(countRaw) || (countRaw as number) < 1) {
    return { ok: false, error: "count must be a positive integer" };
  }

  const seen = new Set<string>();
  const candidates: AssignmentCandidate[] = [];
  for (const entry of candidatesRaw as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, error: "each candidate must be an object" };
    }
    const c = entry as Record<string, unknown>;
    if (typeof c.attestor !== "string" || c.attestor.trim() === "") {
      return { ok: false, error: "each candidate needs an attestor ID" };
    }
    if (seen.has(c.attestor)) {
      return { ok: false, error: `duplicate candidate: ${c.attestor}` };
    }
    seen.add(c.attestor);
    if (typeof c.reputation !== "number" || !Number.isFinite(c.reputation) || c.reputation < 0) {
      return { ok: false, error: `candidate ${c.attestor} needs a non-negative reputation` };
    }
    if (typeof c.stake !== "number" || !Number.isFinite(c.stake) || c.stake < 0) {
      return { ok: false, error: `candidate ${c.attestor} needs a non-negative stake` };
    }
    if (!Number.isInteger(c.capacity) || (c.capacity as number) < 1) {
      return { ok: false, error: `candidate ${c.attestor} needs a positive integer capacity` };
    }
    if (c.region !== undefined && typeof c.region !== "string") {
      return { ok: false, error: `candidate ${c.attestor} region must be a string` };
    }
    candidates.push({
      attestor: c.attestor,
      reputation: c.reputation,
      stake: c.stake,
      capacity: c.capacity as number,
      ...(typeof c.region === "string" ? { region: c.region } : {}),
    });
  }
  return { ok: true, candidates, count: countRaw as number };
}

/**
 * Picks `count` attestors from `candidates` that have spare capacity and satisfy the
 * quorum policy. Returns the chosen IDs and the slice's quorum score.
 */
export function assignAttestors(
  candidatesRaw: unknown,
  countRaw: unknown,
  deps: AssignmentDeps = {}
): AssignmentResult {
  const balancer = deps.balancer ?? attestorLoadBalancer;
  const policy = deps.policy ?? quorumPolicyStore;

  const parsed = parseInput(candidatesRaw, countRaw);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };

  for (const candidate of parsed.candidates) {
    balancer.register(candidate.attestor, candidate.capacity);
  }
  const byId = new Map(parsed.candidates.map((c) => [c.attestor, c] as const));

  let chosen: string[];
  try {
    chosen = balancer.assign(
      parsed.candidates.map((c) => c.attestor),
      parsed.count
    );
  } catch (error) {
    return {
      ok: false,
      status: 409,
      error: error instanceof Error ? error.message : "no attestor capacity available",
    };
  }

  const members = chosen.map((id) => byId.get(id)!);
  const check = policy.checkAssignment(members);
  if (!check.ok) {
    for (const id of chosen) balancer.release(id);
    return { ok: false, status: 422, error: check.reason };
  }

  return { ok: true, attestors: chosen, score: policy.scoreSlice(members).score };
}

/** Returns one unit of capacity per known attestor whose assignment is finished. Returns the count released. */
export function releaseAttestors(attestorsRaw: unknown, deps: AssignmentDeps = {}): number {
  const balancer = deps.balancer ?? attestorLoadBalancer;
  if (!Array.isArray(attestorsRaw)) return 0;
  const known = new Set(balancer.snapshot().map((load) => load.attestorId));
  let released = 0;
  for (const id of attestorsRaw) {
    if (typeof id !== "string" || !known.has(id)) continue;
    balancer.release(id);
    released += 1;
  }
  return released;
}
