import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { EventStore } from "../src/bridge/eventStore.js";
import { Bridge } from "../src/bridge/bridge.js";
import { LocalBus } from "../src/pubsub/LocalBus.js";
import type { IndexedEvent } from "../src/types.js";
import { LoanWebhookEventMapper, createIndexedEventDispatcher } from "../src/webhooks/eventDispatch.js";
import { dispatchEventToSubscribers } from "../src/http/webhookRoutes.js";
import { webhookRegistry } from "../src/webhooks/signature.js";
import type { WebhookSender } from "../src/webhooks/delivery.js";

function row(partial: Partial<IndexedEvent>): IndexedEvent {
  return {
    id: 1,
    ledger: 1,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    txHash: "tx",
    contractId: "C...",
    category: "loan",
    action: "request",
    value: {},
    ...partial,
  } as IndexedEvent;
}

describe("LoanWebhookEventMapper (#2297)", () => {
  it("maps a loan request to loan_issued with the loan id and amount", () => {
    const mapper = new LoanWebhookEventMapper();
    const events = mapper.map(
      row({ action: "request", value: { loan_id: 7, borrower: "GB", amount_stroops: 500 } })
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "loan_issued",
      data: { loanId: 7, borrower: "GB", amountStroops: 500, eventId: 1 },
    });
  });

  it("maps a repayment to payment_received and correlates it with the borrower's loan", () => {
    const mapper = new LoanWebhookEventMapper();
    mapper.map(row({ action: "request", value: { loan_id: 7, borrower: "GB", amount_stroops: 1000 } }));
    const events = mapper.map(row({ id: 2, action: "repay", value: { borrower: "GB", payment_stroops: 200 } }));
    expect(events).toEqual([
      expect.objectContaining({ event: "payment_received", data: expect.objectContaining({ loanId: 7, paymentStroops: 200 }) }),
    ]);
  });

  it("emits loan_completed when repayments reach the full loan amount", () => {
    const mapper = new LoanWebhookEventMapper();
    mapper.map(row({ action: "request", value: { loan_id: 9, borrower: "GB", amount_stroops: 300 } }));
    mapper.map(row({ id: 2, action: "repay", value: { borrower: "GB", payment_stroops: 100 } }));
    const final = mapper.map(row({ id: 3, action: "repay", value: { borrower: "GB", payment_stroops: 200 } }));
    expect(final.map((e) => e.event)).toEqual(["payment_received", "loan_completed"]);
    expect(final[1]!.data).toMatchObject({ loanId: 9, repaidStroops: 300 });
  });

  it("maps a slash to default_occurred and clears the borrower's active loan", () => {
    const mapper = new LoanWebhookEventMapper();
    mapper.map(row({ action: "request", value: { loan_id: 4, borrower: "GB", amount_stroops: 800 } }));
    const events = mapper.map(row({ id: 2, action: "slash", value: { borrower: "GB", total_slashed_stroops: 800 } }));
    expect(events).toEqual([
      expect.objectContaining({ event: "default_occurred", data: expect.objectContaining({ loanId: 4, slashedStroops: 800 }) }),
    ]);
    // A later repayment no longer belongs to the defaulted loan.
    const after = mapper.map(row({ id: 3, action: "repay", value: { borrower: "GB", payment_stroops: 1 } }));
    expect(after[0]!.data.loanId).toBeUndefined();
  });

  it("ignores admin, vouch and unknown rows", () => {
    const mapper = new LoanWebhookEventMapper();
    expect(mapper.map(row({ category: "vouch", action: "create", value: { borrower: "GB" } }))).toEqual([]);
    expect(mapper.map(row({ category: "admin", action: "pause", value: {} }))).toEqual([]);
    expect(mapper.map(row({ action: "config", value: { borrower: "GB" } }))).toEqual([]);
  });
});

const TEST_COST_ALLOCATION = { contractFeeStroopsPerTx: 100_000, apiServerMonthlyCostCents: 0, storageMonthlyCostCents: 0 };
const TEST_PARTITION_GUARD = { failureThreshold: 5, maxQueuedWrites: 500 };

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("indexed event to webhook delivery (#2297)", () => {
  const cleanups: Array<() => void> = [];
  const registrationIds: string[] = [];
  let bridge: Bridge | undefined;

  afterEach(async () => {
    await bridge?.stop();
    bridge = undefined;
    // The webhook registry is process-wide, so drop this test's subscribers before the next one.
    for (const id of registrationIds.splice(0)) await webhookRegistry.deleteWebhook(id);
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function makeIndexer() {
    const dir = mkdtempSync(join(tmpdir(), "qc-webhook-dispatch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "indexer.db");
    const db = new Database(path);
    db.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ledger INTEGER NOT NULL,
        ledger_closed_at TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        value_json TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      `INSERT INTO events (ledger, ledger_closed_at, tx_hash, contract_id, category, action, value_json)
       VALUES (1, '2026-01-01T00:00:00Z', 'tx', 'C...', @category, @action, @value)`
    );
    cleanups.push(() => db.close());
    return {
      path,
      insert: (category: string, action: string, value: Record<string, unknown>) =>
        insert.run({ category, action, value: JSON.stringify(value) }),
    };
  }

  it("delivers a newly indexed loan request to a subscribed webhook, and skips history", async () => {
    const indexer = makeIndexer();
    // A row that predates this process: it must not be re-delivered as a new event.
    indexer.insert("loan", "request", { loan_id: 1, borrower: "GB_OLD", amount_stroops: 10 });

    const registration = await webhookRegistry.registerWebhook("https://subscriber.example/hook", ["loan_issued"]);
    registrationIds.push(registration.id);
    const sent: Array<{ url: string; body: unknown }> = [];
    const sender: WebhookSender = async (url, _headers, body) => {
      sent.push({ url, body });
      return { ok: true, statusCode: 200 };
    };
    const errors: unknown[] = [];

    const store = new EventStore(indexer.path);
    bridge = new Bridge({
      bus: new LocalBus(),
      store,
      instanceId: "test-instance",
      pollIntervalMs: 5,
      leaderLockTtlMs: 5000,
      costAllocation: TEST_COST_ALLOCATION,
      partitionGuard: TEST_PARTITION_GUARD,
      onIndexedEvent: createIndexedEventDispatcher({
        dispatch: (event, data) => dispatchEventToSubscribers(event, data, sender),
        onError: (error) => errors.push(error),
      }),
    });
    bridge.start();

    indexer.insert("loan", "request", { loan_id: 2, borrower: "GB_NEW", amount_stroops: 250 });

    await waitFor(() => sent.length === 1);
    expect(errors).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(registration.url);
    const payload = JSON.stringify(sent[0]!.body);
    expect(payload).toContain("loan_issued");
    expect(payload).toContain("GB_NEW");
    expect(payload).not.toContain("GB_OLD");
  });

  it("does not deliver events to a webhook that did not subscribe to them", async () => {
    const indexer = makeIndexer();
    const registration = await webhookRegistry.registerWebhook("https://only-defaults.example/hook", ["default_occurred"]);
    registrationIds.push(registration.id);
    const sent: unknown[] = [];
    const sender: WebhookSender = async (url, _headers, body) => {
      if (url !== registration.url) return { ok: true, statusCode: 200 };
      sent.push(body);
      return { ok: true, statusCode: 200 };
    };

    const store = new EventStore(indexer.path);
    bridge = new Bridge({
      bus: new LocalBus(),
      store,
      instanceId: "test-instance-2",
      pollIntervalMs: 5,
      leaderLockTtlMs: 5000,
      costAllocation: TEST_COST_ALLOCATION,
      partitionGuard: TEST_PARTITION_GUARD,
      onIndexedEvent: createIndexedEventDispatcher({
        dispatch: (event, data) => dispatchEventToSubscribers(event, data, sender),
      }),
    });
    bridge.start();

    indexer.insert("loan", "request", { loan_id: 3, borrower: "GB_X", amount_stroops: 5 });
    indexer.insert("loan", "slash", { borrower: "GB_X", total_slashed_stroops: 5 });

    await waitFor(() => sent.length === 1);
    expect(JSON.stringify(sent[0])).toContain("default_occurred");
    expect(sent).toHaveLength(1);
  });
});
