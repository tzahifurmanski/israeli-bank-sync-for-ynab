/**
 * review-view.ts — what the review tools show an agent, built from the app's JSON (pure).
 *
 * The fields an agent needs to judge a row and nothing it does not: the bank's date, amount and
 * text, the row's current payee, category and memo, the sync's suggestion and where it came from,
 * the review status, whether the row is a transfer or a split, and what it may propose on it.
 * `canPropose` is advisory: it says in advance what the app's agent branch will refuse, and the
 * app checks again under its lock (web/src/lib/row-patch.ts, DECISIONS #131).
 */

import type {
  CategoryGroup,
  ReconcileAccount,
  FieldProposal,
  ReviewRow,
  ReviewSession,
  SessionSummary,
} from './app-types.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export interface SessionView {
  sessionId: string;
  account: string;
  accountId: string;
  provider: string;
  createdAt: string;
  status: string;
  /** Rows not yet imported, as the dashboard counts them. */
  rowsWaiting: { new: number; pendingUpdates: number };
}

export function sessionView(summary: SessionSummary): SessionView {
  return {
    sessionId: summary.id,
    account: summary.ynabAccountName,
    accountId: summary.ynabAccountId,
    provider: summary.provider,
    createdAt: summary.createdAt,
    status: summary.status,
    rowsWaiting: summary.waiting ?? {
      new: summary.stats.new,
      pendingUpdates: summary.stats.pendingMatches,
    },
  };
}

export interface ProposeAllowed {
  payee: boolean;
  category: boolean;
  memo: boolean;
}

export const isTransferRow = (row: ReviewRow): boolean => !!row.transferPayeeId;
export const isSplitRow = (row: ReviewRow): boolean => (row.splitLines?.length ?? 0) > 0;

/**
 * What an agent may propose on a row of a WAITING session (the caller checks that): nothing on a
 * row that is not `pending`; never the payee or category of a transfer; never a single category
 * on a split or on a pending update whose YNAB transaction is a split (`categoryLocked`).
 */
export function proposeAllowed(row: ReviewRow): ProposeAllowed {
  if (row.reviewStatus !== 'pending') return { payee: false, category: false, memo: false };
  const transfer = isTransferRow(row);
  return {
    payee: !transfer,
    category: !transfer && !isSplitRow(row) && row.categoryLocked !== true,
    memo: true,
  };
}

export interface RowView {
  rowId: string;
  kind: 'new' | 'pendingUpdate';
  date: string;
  /** Currency units, as the bank gave it: negative is money out. */
  amount: number;
  bankDescription: string;
  bankMemo: string | null;
  payee: string;
  categoryId: string | null;
  categoryName: string | null;
  memo: string | null;
  suggestion: {
    categoryId: string;
    categoryName: string;
    source: string;
    confidence: string;
    reason: string;
  } | null;
  reviewStatus: string;
  isTransfer: boolean;
  transferAccount: string | null;
  isSplit: boolean;
  categoryLocked: boolean;
  /** True when the agent may propose anything on it. */
  editable: boolean;
  canPropose: ProposeAllowed;
  /** What an agent proposed earlier, if anything (the app shows an "Agent" chip while the row
   *  still carries it). A category proposal shows as `suggestion.source: "agent"`. */
  agentProposed: { payee: FieldProposal | null; memo: FieldProposal | null };
  /** The YNAB transaction a pending update will change. */
  existingYnab?: {
    date: string;
    amount: number;
    payee: string | null;
    category: string | null;
    memo: string | null;
  };
}

export function rowView(row: ReviewRow, kind: RowView['kind']): RowView {
  const allowed = proposeAllowed(row);
  const suggestion = row.categorySuggestion;
  const view: RowView = {
    rowId: row.rowId,
    kind,
    date: row.provider.date,
    amount: row.provider.amount,
    bankDescription: row.provider.description,
    bankMemo: (kind === 'pendingUpdate' ? row.bankMemo : row.provider.memo) ?? null,
    payee: row.payeeName,
    categoryId: row.categoryId,
    categoryName: row.categoryName,
    memo: row.memo,
    suggestion: suggestion
      ? {
          categoryId: suggestion.categoryId,
          categoryName: suggestion.categoryName,
          source: suggestion.source,
          confidence: suggestion.confidence,
          reason: suggestion.reason,
        }
      : null,
    reviewStatus: row.reviewStatus,
    isTransfer: isTransferRow(row),
    transferAccount: row.transferAccountName ?? null,
    isSplit: isSplitRow(row),
    categoryLocked: row.categoryLocked === true,
    editable: allowed.payee || allowed.category || allowed.memo,
    canPropose: allowed,
    agentProposed: { payee: row.agentPayee ?? null, memo: row.agentMemo ?? null },
  };
  if (kind === 'pendingUpdate' && row.ynabTransaction) {
    const y = row.ynabTransaction;
    view.existingYnab = {
      date: y.date,
      amount: y.amount / 1000,
      payee: y.payee_name,
      category: y.category_name ?? null,
      memo: y.memo,
    };
  }
  return view;
}

/** Every row of a session in review order (new transactions, then pending updates), with kind. */
export function sessionRows(
  session: ReviewSession
): Array<{ row: ReviewRow; kind: RowView['kind'] }> {
  return [
    ...session.newTransactions.map((row) => ({ row, kind: 'new' as const })),
    ...session.pendingUpdates.map((row) => ({ row, kind: 'pendingUpdate' as const })),
  ];
}

export interface RowPage {
  totalRows: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  rows: RowView[];
}

/** One page of a session's rows; `status: 'pending'` keeps only the rows still pending review. */
export function pageOfRows(
  session: ReviewSession,
  options: { offset: number; limit: number; status: 'pending' | 'all' }
): RowPage {
  const all = sessionRows(session).filter(
    ({ row }) => options.status === 'all' || row.reviewStatus === 'pending'
  );
  const slice = all.slice(options.offset, options.offset + options.limit);
  const end = options.offset + slice.length;
  return {
    totalRows: all.length,
    offset: options.offset,
    limit: options.limit,
    nextOffset: end < all.length ? end : null,
    rows: slice.map(({ row, kind }) => rowView(row, kind)),
  };
}

export interface CategoryView {
  id: string;
  /** The full name, `Group / Category`, as review shows it. */
  name: string;
  group: string;
}

/**
 * The session's categories: its snapshot, which holds only visible (not hidden, not deleted),
 * assignable YNAB categories. `Inflow: Ready to Assign` is among them; it is income-only, and the
 * app refuses it on an expense.
 */
export function categoryList(groups: CategoryGroup[]): CategoryView[] {
  return groups.flatMap((group) =>
    group.categories.map((cat) => ({ id: cat.id, name: cat.fullName, group: group.groupName }))
  );
}

/** One account's balance check as the status tool shows it: states and balances, no rows. */
export interface ReconcileView {
  ynabAccountName: string;
  provider: string;
  state: string;
  differenceMilli: number | null;
  /**
   * What the provider reported at the last check; null when it gave none, none was run, or it is
   * not the figure of the bill a reconciled card's state is about.
   */
  providerBalanceMilli: number | null;
  /** YNAB's cleared balance, read when the app answered. */
  liveClearedMilli: number;
  checkedAt: string | null;
  /** When the app's own Reconcile ran (state `reconciled`); null when it never did. */
  reconciledAt: string | null;
  /** The Israel date (YYYY-MM-DD) of the card bill the check compared; null for any other check. */
  billingDate: string | null;
}

export function reconcileView(account: ReconcileAccount): ReconcileView {
  // A reconciled card names the bill a person reconciled; a check of another bill is not its figure.
  const otherBill =
    account.state === 'reconciled' &&
    typeof account.billingDate === 'string' &&
    account.check?.bill?.billingDate !== account.billingDate;
  return {
    ynabAccountName: account.ynabAccountName,
    provider: account.provider,
    state: account.state,
    differenceMilli: account.differenceMilli,
    providerBalanceMilli: otherBill ? null : (account.check?.providerBalanceMilli ?? null),
    liveClearedMilli: account.liveClearedMilli,
    checkedAt: account.check?.checkedAt ?? null,
    reconciledAt: account.reconciledAt,
    billingDate: account.billingDate ?? account.check?.bill?.billingDate ?? null,
  };
}
