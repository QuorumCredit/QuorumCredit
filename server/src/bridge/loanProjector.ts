import type { IndexedEvent, LoanRecord } from "../types.js";

/**
 * Projects the indexer's decoded loan/vouch events onto the dashboard's LoanRecord
 * shape (dashboard/src/loanSlice.ts).
 *
 * As of the v2 enriched decoder (`tools/indexer/src/indexer.rs` `simplify_value`),
 * `loan/request` events now include `loan_id` (u64), `deadline` (unix timestamp u64),
 * and `vouchers` (array of voucher address hex strings). This projector uses `loan_id`
 * as the primary key, enabling correct tracking of multiple concurrent loans per borrower.
 *
 * Backward compatibility: if a `loan/request` event lacks `loan_id` (old v1 events),
 * the projector falls back to a synthetic id derived from the borrower address so that
 * existing indexed history continues to render without data loss.
 */
/** Default time a terminal (Repaid / Defaulted) loan is kept after it closes: 24 hours. */
export const DEFAULT_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface LoanProjectorOptions {
  /**
   * How long a terminal loan stays queryable after it closes, measured against the
   * ledger-close time of the event that closed it. Older terminal loans are evicted.
   */
  terminalRetentionMs?: number;
}

export class LoanProjector {
  private readonly byLoanId = new Map<string, LoanRecord>();
  /** Keys of loans that are still Active, grouped by borrower. Only active loans are indexed. */
  private readonly activeByBorrower = new Map<string, Set<string>>();
  /**
   * Terminal loan keys mapped to the close time (ms). Map iteration order is insertion
   * order, so the oldest entries sit at the front and eviction can stop at the first
   * entry still inside the retention window.
   */
  private readonly terminalAt = new Map<string, number>();
  private readonly terminalRetentionMs: number;
  private latestEventMs = 0;

  constructor(opts: LoanProjectorOptions = {}) {
    this.terminalRetentionMs = Math.max(0, opts.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS);
  }

  /** Number of loan records currently held in memory (active plus retained terminal loans). */
  get size(): number {
    return this.byLoanId.size;
  }

  applyEvent(event: IndexedEvent): LoanRecord | null {
    if (event.category !== "loan") return null;
    const v = event.value;
    const borrower = typeof v.borrower === "string" ? v.borrower : undefined;
    if (!borrower) return null;

    const createdAt = Math.floor(new Date(event.ledgerClosedAt).getTime() / 1000) || 0;

    // Determine the map key: prefer real loan_id from decoded event, fall back to
    // synthetic id for old events that pre-date the v2 decoder.
    const rawLoanId = v.loan_id;
    const loanKey =
      rawLoanId !== undefined && rawLoanId !== null
        ? String(rawLoanId)
        : String(syntheticLoanId(borrower));

    const existing = this.byLoanId.get(loanKey);
    const base: LoanRecord = existing ?? {
      id: rawLoanId !== undefined && rawLoanId !== null ? Number(rawLoanId) : syntheticLoanId(borrower),
      borrower,
      amount: 0,
      amount_repaid: 0,
      total_yield: 0,
      status: "None",
      created_at: createdAt,
      deadline: 0,
      loan_purpose: "",
      vouchers: [],
    };

    function num(key: string): number {
      const raw = v[key];
      return typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) || 0 : 0;
    }

    const updated = applyLoanFields(base, event, num);
    if (!updated) return null;

    const eventMs = Date.parse(event.ledgerClosedAt);
    if (Number.isFinite(eventMs) && eventMs > this.latestEventMs) this.latestEventMs = eventMs;

    this.byLoanId.set(loanKey, updated);
    this.updateIndexes(loanKey, updated);
    this.evictExpiredTerminal();
    return updated;
  }

  /**
   * Returns all retained LoanRecords (active loans plus terminal loans still inside
   * the retention window).
   */
  getAll(): LoanRecord[] {
    return Array.from(this.byLoanId.values());
  }

  /**
   * Returns the LoanRecord for a given borrower address. Active loans are preferred;
   * when a borrower has no active loan, the most recent retained terminal loan is
   * returned. Returns undefined once every loan for the borrower has been evicted.
   */
  get(borrower: string): LoanRecord | undefined {
    const active = this.activeByBorrower.get(borrower);
    if (active) {
      for (const key of active) {
        const record = this.byLoanId.get(key);
        if (record) return record;
      }
    }
    let found: LoanRecord | undefined;
    let foundClosedAt = -Infinity;
    for (const [key, record] of this.byLoanId) {
      if (record.borrower !== borrower) continue;
      const closedAt = this.terminalAt.get(key) ?? -Infinity;
      if (!found || closedAt >= foundClosedAt) {
        found = record;
        foundClosedAt = closedAt;
      }
    }
    return found;
  }

  private updateIndexes(key: string, record: LoanRecord): void {
    if (record.status === "Active") {
      let keys = this.activeByBorrower.get(record.borrower);
      if (!keys) {
        keys = new Set();
        this.activeByBorrower.set(record.borrower, keys);
      }
      keys.add(key);
      this.terminalAt.delete(key);
      return;
    }

    const keys = this.activeByBorrower.get(record.borrower);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.activeByBorrower.delete(record.borrower);
    }
    if (record.status === "Repaid" || record.status === "Defaulted") {
      // Re-insert so the map stays ordered by close time.
      this.terminalAt.delete(key);
      this.terminalAt.set(key, this.latestEventMs);
    }
  }

  private evictExpiredTerminal(): void {
    const cutoff = this.latestEventMs - this.terminalRetentionMs;
    for (const [key, closedAt] of this.terminalAt) {
      if (closedAt > cutoff) break;
      this.terminalAt.delete(key);
      this.byLoanId.delete(key);
    }
  }
}


function applyLoanFields(
  base: LoanRecord,
  event: IndexedEvent,
  num: (key: string) => number
): LoanRecord | null {
  if (event.category !== "loan") return null;
  const v = event.value;

  switch (event.action) {
    case "request": {
      // Populate deadline from decoded event when available.
      const deadline =
        typeof v.deadline === "number" && v.deadline > 0
          ? v.deadline
          : typeof v.deadline === "string" && Number(v.deadline) > 0
          ? Number(v.deadline)
          : base.deadline;

      // Populate vouchers from decoded event when available.
      const vouchers: LoanRecord["vouchers"] = Array.isArray(v.vouchers)
        ? (v.vouchers as string[]).map((addr) => ({
            voucher: addr,
            stake: 0,
            vouch_timestamp: 0,
          }))
        : base.vouchers;

      return {
        ...base,
        amount: num("amount_stroops"),
        amount_repaid: 0,
        status: "Active",
        loan_purpose: typeof v.loan_purpose === "string" ? v.loan_purpose : base.loan_purpose,
        deadline,
        vouchers,
      };
    }
    case "repay": {
      const amountRepaid = base.amount_repaid + num("payment_stroops");
      return {
        ...base,
        amount_repaid: amountRepaid,
        status: amountRepaid >= base.amount && base.amount > 0 ? "Repaid" : base.status,
      };
    }
    case "slash":
      return { ...base, status: "Defaulted" };
    default:
      return null;
  }
}

/**
 * Generates a stable synthetic loan id from a borrower address string.
 * Used only as a fallback for pre-v2 events that lack a real `loan_id`.
 */
function syntheticLoanId(borrower: string): number {
  let hash = 0;
  for (let i = 0; i < borrower.length; i++) {
    hash = (hash * 31 + borrower.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}
