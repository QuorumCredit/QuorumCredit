export interface EndpointRateLimitConfig {
  endpoint: string;
  requestsPerMinute: number;
  burst: number;
}

export interface QuorumSliceMember {
  attestor: string;
  reputation: number;
  stake: number;
  region?: string;
}

export interface QuorumDifficultyScore {
  memberCount: number;
  totalStake: number;
  averageReputation: number;
  regionDiversity: number;
  score: number;
}

export interface ReputationDecayConfig {
  decayPerDayBps: number;
  floor: number;
}

/**
 * Rules every attestor assignment must satisfy (#2299). `minMembers` is the smallest
 * number of attestors in a slice. `minScore` is the smallest quorum difficulty score
 * (0-100) that `scoreSlice` assigns to the slice.
 */
export interface AssignmentPolicy {
  minMembers: number;
  minScore: number;
}

export type AssignmentPolicyCheck = { ok: true } | { ok: false; reason: string };

export const DEFAULT_ASSIGNMENT_POLICY: AssignmentPolicy = { minMembers: 1, minScore: 0 };

/** Throws a RangeError when the policy cannot be enforced. */
export function validateAssignmentPolicy(policy: AssignmentPolicy): void {
  if (!Number.isInteger(policy.minMembers) || policy.minMembers < 1) {
    throw new RangeError("minMembers must be a positive integer");
  }
  if (!Number.isFinite(policy.minScore) || policy.minScore < 0 || policy.minScore > 100) {
    throw new RangeError("minScore must be between 0 and 100");
  }
}

const DEFAULT_DECAY: ReputationDecayConfig = {
  decayPerDayBps: 50,
  floor: 100,
};

export class QuorumPolicyStore {
  private readonly rateLimits = new Map<string, EndpointRateLimitConfig>();
  private assignmentPolicy: AssignmentPolicy = { ...DEFAULT_ASSIGNMENT_POLICY };

  setAssignmentPolicy(policy: AssignmentPolicy): AssignmentPolicy {
    validateAssignmentPolicy(policy);
    this.assignmentPolicy = { minMembers: policy.minMembers, minScore: policy.minScore };
    return { ...this.assignmentPolicy };
  }

  getAssignmentPolicy(): AssignmentPolicy {
    return { ...this.assignmentPolicy };
  }

  /** Whether a candidate slice may be assigned under the current policy. */
  checkAssignment(members: QuorumSliceMember[]): AssignmentPolicyCheck {
    const { minMembers, minScore } = this.assignmentPolicy;
    if (members.length < minMembers) {
      return { ok: false, reason: `assignment needs at least ${minMembers} attestors, got ${members.length}` };
    }
    const score = this.scoreSlice(members).score;
    if (score < minScore) {
      return { ok: false, reason: `slice quorum score ${score} is below the required ${minScore}` };
    }
    return { ok: true };
  }

  setEndpointRateLimit(config: EndpointRateLimitConfig): EndpointRateLimitConfig {
    if (!config.endpoint.startsWith('/')) throw new Error('endpoint must start with /');
    if (config.requestsPerMinute <= 0) throw new Error('requestsPerMinute must be positive');
    if (config.burst < config.requestsPerMinute) throw new Error('burst must be at least requestsPerMinute');
    this.rateLimits.set(config.endpoint, config);
    return config;
  }

  listEndpointRateLimits(): EndpointRateLimitConfig[] {
    return Array.from(this.rateLimits.values()).sort((a, b) => a.endpoint.localeCompare(b.endpoint));
  }

  scoreSlice(members: QuorumSliceMember[]): QuorumDifficultyScore {
    if (members.length === 0) {
      return { memberCount: 0, totalStake: 0, averageReputation: 0, regionDiversity: 0, score: 0 };
    }

    const totalStake = members.reduce((sum, member) => sum + Math.max(0, member.stake), 0);
    const averageReputation = members.reduce((sum, member) => sum + Math.max(0, member.reputation), 0) / members.length;
    const regions = new Set(members.map((member) => member.region).filter(Boolean));
    const regionDiversity = regions.size / members.length;
    const stakeWeight = Math.min(totalStake / 1_000_000, 1);
    const reputationWeight = Math.min(averageReputation / 1_000, 1);
    const sizeWeight = Math.min(members.length / 7, 1);
    const score = Math.round((stakeWeight * 40 + reputationWeight * 40 + regionDiversity * 10 + sizeWeight * 10) * 100) / 100;

    return { memberCount: members.length, totalStake, averageReputation, regionDiversity, score };
  }

  applyReputationDecay(
    reputation: number,
    inactiveDays: number,
    config: ReputationDecayConfig = DEFAULT_DECAY,
  ): number {
    const decay = reputation * (config.decayPerDayBps / 10_000) * Math.max(0, inactiveDays);
    return Math.max(config.floor, Math.round(reputation - decay));
  }

  evolveComposition(
    current: QuorumSliceMember[],
    candidates: QuorumSliceMember[],
    targetSize = current.length,
  ): QuorumSliceMember[] {
    const byAttestor = new Map<string, QuorumSliceMember>();
    for (const member of [...current, ...candidates]) {
      const existing = byAttestor.get(member.attestor);
      if (!existing || member.reputation + member.stake > existing.reputation + existing.stake) {
        byAttestor.set(member.attestor, member);
      }
    }

    return Array.from(byAttestor.values())
      .sort((a, b) => (b.reputation + b.stake) - (a.reputation + a.stake))
      .slice(0, Math.max(1, targetSize));
  }
}

export const quorumPolicyStore = new QuorumPolicyStore();
