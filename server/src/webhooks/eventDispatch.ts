/**
 * Connects indexed contract events to webhook subscribers (#2297).
 *
 * The bridge tails the indexer's `events` table. Each new row is turned into zero or
 * more subscribable webhook events here, then handed to `dispatchEventToSubscribers`.
 *
 * Mapping from indexer (category, action):
 * - loan/request -> loan_issued     (the loan is active once requested)
 * - loan/repay   -> payment_received
 * - loan/slash   -> default_occurred
 * - loan_completed is emitted with the repayment that brings the borrower's active
 *   loan to its full amount.
 *
 * Repayment and slash rows carry no loan ID, so the mapper tracks each borrower's
 * active loan from its request row.
 */

import type { IndexedEvent } from "../types.js";
import type { WebhookEventType } from "./delivery.js";

export interface WebhookEventEnvelope {
  event: WebhookEventType;
  data: Record<string, unknown>;
}

interface ActiveLoan {
  loanId: number | undefined;
  amount: number;
  repaid: number;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function toText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export class LoanWebhookEventMapper {
  private readonly activeLoanByBorrower = new Map<string, ActiveLoan>();

  /** Translate one indexed row into the webhook events it produces, in delivery order. */
  map(row: IndexedEvent): WebhookEventEnvelope[] {
    if (row.category !== "loan") return [];
    const value = (row.value ?? {}) as Record<string, unknown>;
    const borrower = toText(value.borrower);
    const context = {
      eventId: row.id,
      ledger: row.ledger,
      ledgerClosedAt: row.ledgerClosedAt,
      txHash: row.txHash,
      contractId: row.contractId,
    };

    switch (row.action) {
      case "request": {
        if (!borrower) return [];
        const loanId = toNumber(value.loan_id);
        const amount = toNumber(value.amount_stroops) ?? 0;
        this.activeLoanByBorrower.set(borrower, { loanId, amount, repaid: 0 });
        return [
          {
            event: "loan_issued",
            data: { ...context, borrower, loanId, amountStroops: amount },
          },
        ];
      }
      case "repay": {
        if (!borrower) return [];
        const payment = toNumber(value.payment_stroops) ?? 0;
        const events: WebhookEventEnvelope[] = [
          {
            event: "payment_received",
            data: { ...context, borrower, paymentStroops: payment, loanId: this.activeLoanByBorrower.get(borrower)?.loanId },
          },
        ];
        const loan = this.activeLoanByBorrower.get(borrower);
        if (loan) {
          loan.repaid += payment;
          if (loan.amount > 0 && loan.repaid >= loan.amount) {
            this.activeLoanByBorrower.delete(borrower);
            events.push({
              event: "loan_completed",
              data: { ...context, borrower, loanId: loan.loanId, repaidStroops: loan.repaid },
            });
          }
        }
        return events;
      }
      case "slash": {
        if (!borrower) return [];
        const loan = this.activeLoanByBorrower.get(borrower);
        this.activeLoanByBorrower.delete(borrower);
        return [
          {
            event: "default_occurred",
            data: {
              ...context,
              borrower,
              loanId: loan?.loanId,
              slashedStroops: toNumber(value.total_slashed_stroops) ?? 0,
            },
          },
        ];
      }
      default:
        return [];
    }
  }
}

/**
 * Builds the bridge callback. Each mapped event is dispatched without blocking the
 * bridge's publish loop. Dispatch failures are reported to `onError` and do not stop
 * later events.
 */
export function createIndexedEventDispatcher(options: {
  dispatch: (event: WebhookEventType, data: Record<string, unknown>) => Promise<void>;
  onError?: (error: unknown, event: WebhookEventType) => void;
  mapper?: LoanWebhookEventMapper;
}): (row: IndexedEvent) => void {
  const mapper = options.mapper ?? new LoanWebhookEventMapper();
  return (row: IndexedEvent) => {
    for (const { event, data } of mapper.map(row)) {
      options.dispatch(event, data).catch((error: unknown) => options.onError?.(error, event));
    }
  };
}
