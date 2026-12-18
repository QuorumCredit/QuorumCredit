import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPENSE_PAGE_SIZE,
  ExpenseStore,
  MAX_EXPENSE_PAGE_SIZE,
} from "../src/expenses/expenseStore.js";

// Issue #2291: per-loan expense lists are bounded and reads are paged.

describe("ExpenseStore retention", () => {
  it("keeps only the newest maxExpensesPerLoan rows per loan", () => {
    const store = new ExpenseStore({ maxExpensesPerLoan: 3 });
    for (let i = 1; i <= 5; i++) store.addExpense("loan-1", "other", i, `row ${i}`);

    const retained = store.listExpenses("loan-1", { limit: 500 });
    expect(retained.map((e) => e.amount)).toEqual([3, 4, 5]);
  });

  it("keeps breakdown totals and counts exact after rows are evicted", () => {
    const store = new ExpenseStore({ maxExpensesPerLoan: 2 });
    store.addExpense("loan-2", "business", 10, "a");
    store.addExpense("loan-2", "education", 20, "b");
    store.addExpense("loan-2", "business", 30, "c");

    const breakdown = store.breakdown("loan-2");
    expect(breakdown.expenseCount).toBe(3);
    expect(breakdown.totalRecorded).toBe(60);
    expect(breakdown.byCategory).toEqual({ business: 40, education: 20, healthcare: 0, other: 0 });
  });

  it("does not bound other loans against each other", () => {
    const store = new ExpenseStore({ maxExpensesPerLoan: 1 });
    store.addExpense("loan-a", "other", 1, "a");
    store.addExpense("loan-b", "other", 2, "b");
    store.addExpense("loan-a", "other", 3, "a2");

    expect(store.listExpenses("loan-a").map((e) => e.amount)).toEqual([3]);
    expect(store.listExpenses("loan-b").map((e) => e.amount)).toEqual([2]);
  });
});

describe("ExpenseStore paged reads", () => {
  it("returns the requested window of retained rows", () => {
    const store = new ExpenseStore();
    for (let i = 1; i <= 10; i++) store.addExpense("loan-p", "other", i, "row");

    const page = store.listExpenses("loan-p", { offset: 4, limit: 4 });
    expect(page.map((e) => e.amount)).toEqual([5, 6, 7, 8]);
  });

  it("uses the default page size when no limit is given", () => {
    const store = new ExpenseStore();
    for (let i = 0; i < DEFAULT_EXPENSE_PAGE_SIZE + 25; i++) store.addExpense("loan-d", "other", 1, "row");
    expect(store.listExpenses("loan-d")).toHaveLength(DEFAULT_EXPENSE_PAGE_SIZE);
  });

  it("clamps an oversized limit to the maximum page size", () => {
    const store = new ExpenseStore();
    for (let i = 0; i < MAX_EXPENSE_PAGE_SIZE + 10; i++) store.addExpense("loan-m", "other", 1, "row");
    expect(store.listExpenses("loan-m", { limit: 1_000_000 })).toHaveLength(MAX_EXPENSE_PAGE_SIZE);
  });

  it("returns a copy, so callers cannot mutate retained rows", () => {
    const store = new ExpenseStore();
    store.addExpense("loan-c", "other", 5, "row");
    const rows = store.listExpenses("loan-c");
    rows.length = 0;
    expect(store.listExpenses("loan-c")).toHaveLength(1);
  });

  it("returns empty results for an unknown loan", () => {
    const store = new ExpenseStore();
    expect(store.listExpenses("missing")).toEqual([]);
    expect(store.breakdown("missing").expenseCount).toBe(0);
  });
});
