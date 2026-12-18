export type ExpenseCategory = "business" | "education" | "healthcare" | "other";

const CATEGORIES: ExpenseCategory[] = ["business", "education", "healthcare", "other"];

export function isExpenseCategory(value: unknown): value is ExpenseCategory {
  return typeof value === "string" && (CATEGORIES as string[]).includes(value);
}

/**
 * Expense amounts are integer minor units (cents). Binary floating point
 * cannot represent values such as 0.1 exactly, so fractional amounts are
 * rejected and all totals are sums of integers.
 */
export function isValidExpenseAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export interface Expense {
  id: number;
  loanId: string;
  category: ExpenseCategory;
  /** Integer minor units (cents). */
  amount: number;
  description: string;
  recordedAt: number;
}

export interface ExpenseBreakdown {
  loanId: string;
  expenseCount: number;
  totalRecorded: number;
  byCategory: Record<ExpenseCategory, number>;
  declaredPurpose: string | null;
  /** Whether recorded expenses appear consistent with the declared loan
   * purpose. `null` when no purpose has been registered for this loan. */
  matchesDeclaredPurpose: boolean | null;
}

/** Issue #2291: default number of expense rows retained per loan. */
export const DEFAULT_MAX_EXPENSES_PER_LOAN = 1000;
/** Issue #2291: default and maximum page size for expense reads. */
export const DEFAULT_EXPENSE_PAGE_SIZE = 100;
export const MAX_EXPENSE_PAGE_SIZE = 500;

export interface ExpenseStoreOptions {
  /**
   * Retention limit: once a loan has this many rows, the oldest rows are
   * dropped from the list. Totals and counts in the breakdown are kept
   * separately and stay exact, so eviction only affects the row history.
   */
  maxExpensesPerLoan?: number;
}

export interface ExpensePage {
  offset?: number;
  limit?: number;
}

interface LoanLedger {
  /** Retained rows, oldest first. Bounded by maxExpensesPerLoan. */
  expenses: Expense[];
  /** Every expense ever recorded for the loan, including evicted rows. */
  count: number;
  total: number;
  byCategory: Record<ExpenseCategory, number>;
}

function emptyLedger(): LoanLedger {
  return {
    expenses: [],
    count: 0,
    total: 0,
    byCategory: { business: 0, education: 0, healthcare: 0, other: 0 },
  };
}

/**
 * In-memory expense ledger for borrower loan-use tracking (issue #1170).
 * Not persisted across restarts — this service otherwise only tails the
 * read-only indexer database (see EventStore); expenses are borrower-
 * submitted metadata with no on-chain equivalent, so a bespoke store here
 * (rather than the indexer's sqlite file) keeps write ownership clear.
 *
 * Retention (issue #2291): each loan keeps at most `maxExpensesPerLoan` rows
 * in memory. Older rows are evicted, but the running totals are not, so the
 * breakdown stays exact. Rows are not persisted; the limit is documented here
 * rather than moved to durable storage.
 */
export class ExpenseStore {
  private readonly byLoan = new Map<string, LoanLedger>();
  private readonly declaredPurpose = new Map<string, string>();
  private readonly maxExpensesPerLoan: number;
  private nextId = 1;

  constructor(options: ExpenseStoreOptions = {}) {
    this.maxExpensesPerLoan = Math.max(1, options.maxExpensesPerLoan ?? DEFAULT_MAX_EXPENSES_PER_LOAN);
  }

  setDeclaredPurpose(loanId: string, purpose: string): void {
    this.declaredPurpose.set(loanId, purpose);
  }

  addExpense(loanId: string, category: ExpenseCategory, amount: number, description: string): Expense {
    if (!isValidExpenseAmount(amount)) {
      throw new RangeError("expense amount must be a positive integer number of minor units");
    }
    const expense: Expense = {
      id: this.nextId++,
      loanId,
      category,
      amount,
      description,
      recordedAt: Date.now(),
    };
    let ledger = this.byLoan.get(loanId);
    if (!ledger) {
      ledger = emptyLedger();
      this.byLoan.set(loanId, ledger);
    }
    ledger.expenses.push(expense);
    ledger.count++;
    ledger.total += amount;
    ledger.byCategory[category] += amount;

    const excess = ledger.expenses.length - this.maxExpensesPerLoan;
    if (excess > 0) ledger.expenses.splice(0, excess);
    return expense;
  }

  /** Returns a copy of one page of retained rows, oldest first. */
  listExpenses(loanId: string, page: ExpensePage = {}): Expense[] {
    const retained = this.byLoan.get(loanId)?.expenses ?? [];
    const offset = Math.max(0, Math.floor(page.offset ?? 0));
    const limit = Math.min(
      MAX_EXPENSE_PAGE_SIZE,
      Math.max(1, Math.floor(page.limit ?? DEFAULT_EXPENSE_PAGE_SIZE))
    );
    return retained.slice(offset, offset + limit);
  }

  breakdown(loanId: string): ExpenseBreakdown {
    const ledger = this.byLoan.get(loanId);
    const purpose = this.declaredPurpose.get(loanId) ?? null;
    const byCategory = { ...(ledger?.byCategory ?? emptyLedger().byCategory) };
    const totalRecorded = ledger?.total ?? 0;
    return {
      loanId,
      expenseCount: ledger?.count ?? 0,
      totalRecorded,
      byCategory,
      declaredPurpose: purpose,
      matchesDeclaredPurpose: purpose ? matchesPurpose(purpose, byCategory) : null,
    };
  }
}

/** Flags a loan whose recorded expenses skew heavily toward a category that
 * doesn't appear anywhere in the borrower's declared purpose text. This is a
 * simple keyword heuristic, not a verification workflow. */
function matchesPurpose(purpose: string, byCategory: Record<ExpenseCategory, number>): boolean {
  const lowerPurpose = purpose.toLowerCase();
  const [dominantCategory] = (Object.entries(byCategory) as [ExpenseCategory, number][]).sort(
    (a, b) => b[1] - a[1]
  )[0] ?? ["other", 0];

  if (dominantCategory === "other") return true;
  return lowerPurpose.includes(dominantCategory);
}

export const expenseStore = new ExpenseStore();
