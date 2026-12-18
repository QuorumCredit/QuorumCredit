import { describe, it, expect } from "vitest";
import { LoanProjector } from "../src/bridge/loanProjector.js";
import type { IndexedEvent } from "../src/types.js";

function ev(partial: Partial<IndexedEvent> & Pick<IndexedEvent, "id" | "category" | "action">): IndexedEvent {
  return {
    ledger: 1,
    ledgerClosedAt: new Date().toISOString(),
    txHash: "tx",
    contractId: "C...",
    value: {},
    ...partial,
  };
}

describe("LoanProjector", () => {
  it("ignores non-loan categories", () => {
    const p = new LoanProjector();
    const result = p.applyEvent(ev({ id: 1, category: "vouch", action: "create", value: { borrower: "B1" } }));
    expect(result).toBeNull();
  });

  it("projects a loan/request into an Active LoanRecord", () => {
    const p = new LoanProjector();
    const loan = p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 5000, loan_purpose: "business" },
      })
    );
    expect(loan).not.toBeNull();
    expect(loan?.status).toBe("Active");
    expect(loan?.amount).toBe(5000);
    expect(loan?.loan_purpose).toBe("business");
  });

  it("keeps the same synthetic id across a borrower's lifecycle events", () => {
    const p = new LoanProjector();
    const requested = p.applyEvent(
      ev({ id: 1, category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 1000 } })
    );
    const repaid = p.applyEvent(
      ev({ id: 2, category: "loan", action: "repay", value: { borrower: "B1", payment_stroops: 1000 } })
    );
    expect(repaid?.id).toBe(requested?.id);
    expect(repaid?.status).toBe("Repaid");
  });

  it("assigns different ids to different borrowers", () => {
    const p = new LoanProjector();
    const a = p.applyEvent(
      ev({ id: 1, category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 1000 } })
    );
    const b = p.applyEvent(
      ev({ id: 2, category: "loan", action: "request", value: { borrower: "B2", amount_stroops: 1000 } })
    );
    expect(a?.id).not.toBe(b?.id);
  });

  it("marks a slash as Defaulted without discarding known fields", () => {
    const p = new LoanProjector();
    p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 1000, loan_purpose: "farming" },
      })
    );
    const slashed = p.applyEvent(ev({ id: 2, category: "loan", action: "slash", value: { borrower: "B1" } }));
    expect(slashed?.status).toBe("Defaulted");
    expect(slashed?.loan_purpose).toBe("farming");
  });

  it("only marks Repaid once the cumulative repayment reaches the loan amount", () => {
    const p = new LoanProjector();
    p.applyEvent(ev({ id: 1, category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 1000 } }));
    const partial = p.applyEvent(
      ev({ id: 2, category: "loan", action: "repay", value: { borrower: "B1", payment_stroops: 400 } })
    );
    expect(partial?.status).toBe("Active");
    const full = p.applyEvent(
      ev({ id: 3, category: "loan", action: "repay", value: { borrower: "B1", payment_stroops: 600 } })
    );
    expect(full?.status).toBe("Repaid");
  });

  it("uses real loan_id from decoded event when present", () => {
    const p = new LoanProjector();
    const loan = p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 5000, loan_id: 42, loan_purpose: "business" },
      })
    );
    expect(loan).not.toBeNull();
    // The projected record's id should be the real loan_id, not a synthetic hash
    expect(loan?.id).toBe(42);
    // get() should still find it by borrower
    expect(p.get("B1")).not.toBeUndefined();
    expect(p.get("B1")?.id).toBe(42);
  });

  it("tracks multiple concurrent loans per borrower", () => {
    const p = new LoanProjector();
    const loan1 = p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 1000, loan_id: 101, loan_purpose: "farming" },
      })
    );
    const loan2 = p.applyEvent(
      ev({
        id: 2,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 2000, loan_id: 202, loan_purpose: "equipment" },
      })
    );
    expect(loan1?.id).toBe(101);
    expect(loan2?.id).toBe(202);
    // Both loans should be tracked separately
    const all = p.getAll();
    expect(all).toHaveLength(2);
    const ids = all.map((l) => l.id).sort((a, b) => (a as number) - (b as number));
    expect(ids).toEqual([101, 202]);
  });

  it("populates deadline from decoded event", () => {
    const p = new LoanProjector();
    const deadline = 1_700_000_000;
    const loan = p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 5000, loan_id: 7, deadline },
      })
    );
    expect(loan?.deadline).toBe(deadline);
  });

  it("populates vouchers from decoded event", () => {
    const p = new LoanProjector();
    const vouchers = ["aabbcc", "ddeeff"];
    const loan = p.applyEvent(
      ev({
        id: 1,
        category: "loan",
        action: "request",
        value: { borrower: "B1", amount_stroops: 5000, loan_id: 9, vouchers },
      })
    );
    expect(loan?.vouchers).toHaveLength(2);
    expect(loan?.vouchers[0]).toEqual({ voucher: "aabbcc", stake: 0, vouch_timestamp: 0 });
    expect(loan?.vouchers[1]).toEqual({ voucher: "ddeeff", stake: 0, vouch_timestamp: 0 });
  });
});

describe("LoanProjector retention (#2292)", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const at = (ms: number) => new Date(ms).toISOString();

  it("evicts a terminal loan once the retention window has passed", () => {
    const p = new LoanProjector({ terminalRetentionMs: DAY_MS });
    const t0 = Date.UTC(2026, 0, 1);
    p.applyEvent(ev({ id: 1, ledgerClosedAt: at(t0), category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 100, loan_id: 1 } }));
    p.applyEvent(ev({ id: 2, ledgerClosedAt: at(t0 + 1000), category: "loan", action: "repay", value: { borrower: "B1", payment_stroops: 100, loan_id: 1 } }));
    expect(p.get("B1")?.status).toBe("Repaid");

    // Another borrower's event two days later advances the clock past the window.
    p.applyEvent(ev({ id: 3, ledgerClosedAt: at(t0 + 2 * DAY_MS), category: "loan", action: "request", value: { borrower: "B2", amount_stroops: 100, loan_id: 2 } }));
    expect(p.get("B1")).toBeUndefined();
    expect(p.getAll().map((l) => l.id)).toEqual([2]);
  });

  it("keeps a terminal loan that is still inside the retention window", () => {
    const p = new LoanProjector({ terminalRetentionMs: DAY_MS });
    const t0 = Date.UTC(2026, 0, 1);
    p.applyEvent(ev({ id: 1, ledgerClosedAt: at(t0), category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 100, loan_id: 1 } }));
    p.applyEvent(ev({ id: 2, ledgerClosedAt: at(t0 + 1000), category: "loan", action: "slash", value: { borrower: "B1", loan_id: 1 } }));
    p.applyEvent(ev({ id: 3, ledgerClosedAt: at(t0 + DAY_MS / 2), category: "loan", action: "request", value: { borrower: "B2", amount_stroops: 100, loan_id: 2 } }));
    expect(p.get("B1")?.status).toBe("Defaulted");
    expect(p.size).toBe(2);
  });

  it("prefers an active loan over a terminal one for the same borrower", () => {
    const p = new LoanProjector();
    p.applyEvent(ev({ id: 1, category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 100, loan_id: 1 } }));
    p.applyEvent(ev({ id: 2, category: "loan", action: "repay", value: { borrower: "B1", payment_stroops: 100, loan_id: 1 } }));
    p.applyEvent(ev({ id: 3, category: "loan", action: "request", value: { borrower: "B1", amount_stroops: 500, loan_id: 7 } }));
    expect(p.get("B1")?.id).toBe(7);
    expect(p.get("B1")?.status).toBe("Active");
  });

  it("keeps memory bounded across many simulated loans", () => {
    const retention = DAY_MS;
    const p = new LoanProjector({ terminalRetentionMs: retention });
    const start = Date.UTC(2026, 0, 1);
    const total = 50_000;
    // One loan per minute, each repaid a minute later: far more loans than the retention
    // window can hold, so the projector must evict as it goes.
    for (let i = 0; i < total; i++) {
      const borrower = `B${i}`;
      const requestedAt = start + i * 60_000;
      p.applyEvent(ev({ id: i * 2, ledgerClosedAt: at(requestedAt), category: "loan", action: "request", value: { borrower, amount_stroops: 100, loan_id: i } }));
      p.applyEvent(ev({ id: i * 2 + 1, ledgerClosedAt: at(requestedAt + 60_000), category: "loan", action: "repay", value: { borrower, payment_stroops: 100, loan_id: i } }));
    }
    const windowLoans = Math.ceil(retention / 60_000) + 1;
    expect(p.size).toBeLessThanOrEqual(windowLoans);
    expect(p.get(`B${total - 1}`)?.status).toBe("Repaid");
    expect(p.get("B0")).toBeUndefined();
  });
});
