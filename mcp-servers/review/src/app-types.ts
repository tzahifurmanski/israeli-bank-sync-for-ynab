/**
 * The parts of the app's JSON this server reads (DECISIONS #131).
 *
 * A subset of `SyncSessionSummary` (`src/sync/session-writer.ts`) and `SyncSession` /
 * `SyncSessionCandidate` / `SyncSessionPendingUpdate` (`src/sync/types.ts`), cut to what the tools
 * show. This workspace cannot import those modules (`rootDir: ./src`, the same boundary as the
 * other two servers), so the shapes are restated here; the cross-layer scenario test
 * (`web/src/scenarios/agent-proposal.scenario.test.ts`) runs this server's client against the real
 * routes, which is what keeps them honest. `app-client.ts` checks the containers before use.
 */

export interface SessionSummary {
  id: string;
  createdAt: string;
  provider: string;
  ynabAccountId: string;
  ynabAccountName: string;
  status: string;
  stats: {
    totalFetched: number;
    matched: number;
    pendingMatches: number;
    new: number;
    skipped: number;
    ignored?: number;
  };
  /** Rows not yet imported, counted live (absent on an older app's summaries). */
  waiting?: { new: number; pendingUpdates: number };
}

export interface CategorySuggestion {
  categoryId: string;
  categoryName: string;
  source: string;
  confidence: string;
  reason: string;
}

/** A value an agent wrote into a field, and why (`agentPayee` / `agentMemo` on a row). */
export interface FieldProposal {
  value: string;
  reason: string;
}

/** One review row: a new transaction or a pending update (the latter carries `ynabTransaction`). */
export interface ReviewRow {
  rowId: string;
  provider: { date: string; amount: number; description: string; memo?: string };
  payeeName: string;
  categoryId: string | null;
  categoryName: string | null;
  categorySuggestion: CategorySuggestion | null;
  memo: string | null;
  reviewStatus: string;
  transferPayeeId?: string | null;
  transferAccountName?: string | null;
  splitLines?: unknown[] | null;
  categoryLocked?: boolean;
  bankMemo?: string | null;
  ynabTransaction?: {
    date: string;
    amount: number;
    payee_name: string | null;
    memo: string | null;
    category_name?: string | null;
  };
  agentPayee?: FieldProposal;
  agentMemo?: FieldProposal;
}

export interface CategoryGroup {
  groupId: string;
  groupName: string;
  categories: Array<{ id: string; name: string; fullName: string }>;
}

export interface ReviewSession {
  id: string;
  createdAt: string;
  provider: string;
  ynabAccountId: string;
  ynabAccountName: string;
  status: string;
  fetchDateRange?: { start: string; end: string };
  newTransactions: ReviewRow[];
  pendingUpdates: ReviewRow[];
  /** The session's snapshot: visible, assignable YNAB categories only (hidden and deleted ones
   *  are dropped when the sync writes it). */
  categories: CategoryGroup[];
}

/**
 * One account of `GET /api/reconcile` (`ReconcileAccountView`, `web/src/lib/reconcile-status.ts`),
 * cut to what the status tool shows. `check` carries row lists too; the tool never reads them.
 */
export interface ReconcileAccount {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  state: string;
  differenceMilli: number | null;
  liveClearedMilli: number;
  lastReconciledAt: string | null;
  /** When the app's own Reconcile last ran on the account; null when it never did. */
  reconciledAt: string | null;
  /**
   * The bill the account's state is about: a reconciled card's recorded bill, otherwise the
   * check's bill (the app fills it); absent from an older app.
   */
  billingDate?: string | null;
  check: {
    checkedAt: string;
    providerBalanceMilli: number | null;
    clearedInYnabNotAtSource?: unknown[];
    /** A bill-basis check's bill; the tool shows only its date. */
    bill?: { billingDate: string } | null;
  } | null;
}
