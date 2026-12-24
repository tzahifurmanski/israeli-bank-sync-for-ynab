/**
 * Pure multi-session merge logic for the multi-account Review screen.
 * Framework-free (no fs / fetch / Date.now / React) so the Jest runner
 * tests it (`npm run test:sync`) and the web store imports it via the `@sync/*`
 * alias (a matching webpack alias in `web/next.config.ts` resolves the `.js`
 * import to this `.ts` source).
 *
 * Two jobs:
 *  1. **Lift** the filter/sort/search predicates that the single-session store's
 *     `getFilteredTransactions` had inline, so BOTH the single-session and the
 *     merged paths run identical logic (no behavior drift). These are exported
 *     verbatim: `tabPredicate`, `searchMatcher`, `compareRows`.
 *  2. **Merge** several sessions into one tagged, filterable, sortable view.
 *     Row ids (`new-1`, `upd-1`) are session-LOCAL — two accounts can both have a
 *     `new-1` — so every row is tagged with its origin and identified globally by
 *     `gid = ${sessionId}::${rowId}`. The caller uses the gid for React keys,
 *     selection, focus, and DOM hooks; duplicate gids are impossible by
 *     construction (sessionId is unique, rowId is unique within a session).
 */

import { toProviderKey, deriveKind, type ProviderKey } from './dashboard-view.js';
import { matchesAmount } from './money-format.js';
import { toMilliunits } from './milliunits.js';
import { isTrustedSuggestion } from './agent-proposal.js';
import {
  isSessionDone,
  type SyncSession,
  type SyncSessionCandidate,
  type SyncSessionPendingUpdate,
} from './types.js';

/** A review row before tagging — the shared fields the predicates read. */
export type ReviewRow = SyncSessionCandidate | SyncSessionPendingUpdate;

/**
 * Review tabs. NOTE `'new'` here means "pending AND uncategorized" (the stats-bar chip), NOT
 * "a new-transaction row as opposed to a pending update" — that is `ReviewType`'s `'new'`.
 * Renaming this member is a web-wide change — `stats-bar.tsx` (the chip, whose label is
 * literally "New"), the store's `FilterState.tab` alias in
 * `web/src/stores/session-store.ts`, and `session-store.single.test.ts`'s tab cases — deferred
 * to its own ticket; `tabPredicate`'s test pins the meaning meanwhile.
 */
export type ReviewTab = 'all' | 'new' | 'pending' | 'needs-review' | 'approved';
export type ReviewType = 'all' | 'new' | 'update';
export type SortField = 'date' | 'amount' | 'payee' | 'status';
export type SortDirection = 'asc' | 'desc';
export interface ReviewSort {
  field: SortField;
  direction: SortDirection;
  groupByPayee?: boolean;
}
export interface ReviewFilter {
  tab: ReviewTab;
  type: ReviewType;
  from?: string;
  to?: string;
  /** Omitted for all categories, null for rows without one. */
  categoryId?: string | null | undefined;
}

/**
 * Underscore-prefixed origin metadata stamped onto each merged row. The prefix
 * keeps the base candidate/pending-update shape unchanged so the existing row
 * components (which read `rowId`, `provider`, `payeeName`, …) keep working with
 * no edits. `__provider` is the normalized dashboard key (or `null` for an
 * unsupported provider — callers null-guard the tile).
 */
export interface RowTag {
  __sessionId: string;
  __ynabAccountId: string;
  __provider: ProviderKey | null;
  __accountName: string;
  __kind: 'bank' | 'card';
}

export type TaggedCandidate = SyncSessionCandidate & RowTag;
export type TaggedPendingUpdate = SyncSessionPendingUpdate & RowTag;
export type TaggedRow = TaggedCandidate | TaggedPendingUpdate;

export interface MergedTransactions {
  newTransactions: TaggedCandidate[];
  pendingUpdates: TaggedPendingUpdate[];
}

export interface MergedViewArgs {
  sessions: SyncSession[];
  filter: ReviewFilter;
  sort: ReviewSort;
  search: string;
  /** A single `ynabAccountId` to narrow to, or `null` for "all accounts". */
  accountFilter: string | null;
}

/** One filter chip's worth of data: an account and its total merged row count. */
export interface AccountSummary {
  ynabAccountId: string;
  accountName: string;
  provider: ProviderKey | null;
  count: number;
}

const GID_SEP = '::';

/** Compose the globally-unique row id. */
export function gid(sessionId: string, rowId: string): string {
  return `${sessionId}${GID_SEP}${rowId}`;
}

/** Split a gid back into its session id and (session-local) row id. */
export function parseGid(g: string): { sessionId: string; rowId: string } {
  const i = g.indexOf(GID_SEP);
  if (i === -1) return { sessionId: '', rowId: g };
  return { sessionId: g.slice(0, i), rowId: g.slice(i + GID_SEP.length) };
}

// ── Lifted predicates (ported verbatim from session-store.getFilteredTransactions) ──

/**
 * Tab membership predicate. The `needs-review` branch is every pending row whose suggestion is
 * not TRUSTED (`isTrustedSuggestion`, agent-proposal.ts): no category, a suggestion that is not
 * `high` (a null/absent one included), or any payee, category or memo an AI agent proposed
 * (DECISIONS #131). The filter bar's count uses this same predicate.
 */
export function tabPredicate(row: ReviewRow, tab: ReviewTab): boolean {
  switch (tab) {
    case 'new':
      return row.reviewStatus === 'pending' && row.categoryId === null;
    case 'pending':
      return row.reviewStatus === 'pending';
    case 'needs-review':
      return row.reviewStatus === 'pending' && !isTrustedSuggestion(row);
    case 'approved':
      return row.reviewStatus === 'approved';
    default:
      return true;
  }
}

/** Free-text search over payee / bank description / category / the row's memo AND the bank memo. Empty → all. */
export function searchMatcher(row: ReviewRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    row.payeeName.toLowerCase().includes(q) ||
    row.provider.description.toLowerCase().includes(q) ||
    (row.categoryName ?? '').toLowerCase().includes(q) ||
    (row.memo ?? '').toLowerCase().includes(q) ||
    (row.provider.memo ?? '').toLowerCase().includes(q) ||
    matchesAmount(toMilliunits(row.provider.amount), q)
  );
}

function matchesReview(row: ReviewRow, filter: ReviewFilter, search: string): boolean {
  return (
    (!filter.from || row.provider.date >= filter.from) &&
    (!filter.to || row.provider.date <= filter.to) &&
    (filter.categoryId === undefined || row.categoryId === filter.categoryId) &&
    tabPredicate(row, filter.tab) &&
    searchMatcher(row, search)
  );
}

/** Stable-key comparator (date / amount / payee / status), direction-aware. */
export function compareRows(a: ReviewRow, b: ReviewRow, sort: ReviewSort): number {
  const dir = sort.direction === 'asc' ? 1 : -1;
  if (sort.groupByPayee && sort.field !== 'payee') {
    const byPayee = a.payeeName.localeCompare(b.payeeName);
    if (byPayee) return byPayee;
  }
  switch (sort.field) {
    case 'date':
      return dir * a.provider.date.localeCompare(b.provider.date);
    case 'amount':
      return dir * (a.provider.amount - b.provider.amount);
    case 'payee':
      return dir * a.payeeName.localeCompare(b.payeeName);
    case 'status':
      return dir * a.reviewStatus.localeCompare(b.reviewStatus);
    default:
      return 0;
  }
}

export function sectionTitle(row: ReviewRow, sort: ReviewSort): string {
  if (sort.groupByPayee) return row.payeeName.trim() || 'No payee';
  return 'ynabTransaction' in row ? 'Pending Updates' : 'New Transactions';
}

/** Both the tables and keyboard navigation walk these sections in display order. */
export function reviewSections<A extends ReviewRow, B extends ReviewRow>(
  newTransactions: A[],
  pendingUpdates: B[],
  sort: ReviewSort
): Array<{ title: string; rows: (A | B)[] }> {
  if (!sort.groupByPayee) {
    return [
      { title: 'New Transactions', rows: newTransactions },
      { title: 'Pending Updates', rows: pendingUpdates },
    ].filter((section) => section.rows.length > 0);
  }

  const groups = new Map<string, (A | B)[]>();
  for (const row of [...newTransactions, ...pendingUpdates].sort((a, b) =>
    compareRows(a, b, sort)
  )) {
    const payee = sectionTitle(row, sort);
    const group = groups.get(payee);
    if (group) group.push(row);
    else groups.set(payee, [row]);
  }
  return [...groups].map(([payee, rows]) => ({ title: payee, rows }));
}

/**
 * Cross-session comparator: the lifted `compareRows`, then a deterministic gid
 * tiebreaker so rows that tie on the sort key (e.g. same date in two accounts)
 * keep a stable order run-to-run regardless of session input order. The
 * single-session path uses the bare `compareRows` (no tiebreaker) to stay
 * byte-for-byte identical to its pre-refactor behavior.
 */
function compareTagged(a: TaggedRow, b: TaggedRow, sort: ReviewSort): number {
  const primary = compareRows(a, b, sort);
  if (primary !== 0) return primary;
  return gid(a.__sessionId, a.rowId).localeCompare(gid(b.__sessionId, b.rowId));
}

// ── Tagging + merge ───────────────────────────────────────────────────────────

function sessionTag(s: SyncSession): RowTag {
  return {
    __sessionId: s.id,
    __ynabAccountId: s.ynabAccountId,
    __provider: toProviderKey(s.provider),
    __accountName: s.ynabAccountName,
    __kind: deriveKind({
      ynabAccountId: s.ynabAccountId,
      ynabAccountName: s.ynabAccountName,
      provider: s.provider,
    }),
  };
}

/**
 * Tag every row with its session origin and concatenate across sessions in the
 * given order (the caller passes sessions in `reviewScope` order). No filtering
 * or sorting — `getMergedView` applies those.
 */
export function mergeTransactions(sessions: SyncSession[]): MergedTransactions {
  const newTransactions: TaggedCandidate[] = [];
  const pendingUpdates: TaggedPendingUpdate[] = [];
  for (const s of sessions) {
    const tag = sessionTag(s);
    for (const row of s.newTransactions) newTransactions.push({ ...row, ...tag });
    for (const row of s.pendingUpdates) pendingUpdates.push({ ...row, ...tag });
  }
  return { newTransactions, pendingUpdates };
}

/**
 * The merged, filtered, sorted view the review table renders. Order of ops
 * mirrors the single-session `getFilteredTransactions` (account filter first,
 * then the array-emptying type filter, then tab + search, then sort) so a
 * single-account scope produces the same result the single-session screen would
 * — plus the cross-session gid tiebreaker.
 */
export function getMergedView(args: MergedViewArgs): MergedTransactions {
  const { sessions, filter, sort, search, accountFilter } = args;
  let { newTransactions, pendingUpdates } = mergeTransactions(sessions);

  if (accountFilter) {
    newTransactions = newTransactions.filter((r) => r.__ynabAccountId === accountFilter);
    pendingUpdates = pendingUpdates.filter((r) => r.__ynabAccountId === accountFilter);
  }

  if (filter.type === 'new') pendingUpdates = [];
  else if (filter.type === 'update') newTransactions = [];

  newTransactions = newTransactions.filter((r) => matchesReview(r, filter, search));
  pendingUpdates = pendingUpdates.filter((r) => matchesReview(r, filter, search));

  newTransactions.sort((a, b) => compareTagged(a, b, sort));
  pendingUpdates.sort((a, b) => compareTagged(a, b, sort));

  return { newTransactions, pendingUpdates };
}

/** What the single-session screen filters and sorts by. */
export interface SessionViewArgs {
  filter: ReviewFilter;
  sort: ReviewSort;
  search: string;
}

/**
 * The single-session screen's rows (`/session/[id]`): the same type filter, tab, search and sort
 * as `getMergedView`, on one session's untagged rows, in the same order of steps. Pure, so the
 * screen memoises it on its real inputs; the store's `getFilteredTransactions` is this
 * on the store's state. The session's own arrays are copied, never sorted in place.
 */
export function getSessionView(
  session: SyncSession | null,
  { filter, sort, search }: SessionViewArgs
): { newTransactions: SyncSessionCandidate[]; pendingUpdates: SyncSessionPendingUpdate[] } {
  if (!session) return { newTransactions: [], pendingUpdates: [] };

  let newTxs = [...session.newTransactions];
  let pendingTxs = [...session.pendingUpdates];

  // The type filter reshapes the arrays (not the rows); the per-row predicate, matcher and
  // comparator are the ones the multi-account path uses.
  if (filter.type === 'new') pendingTxs = [];
  else if (filter.type === 'update') newTxs = [];

  newTxs = newTxs.filter((r) => matchesReview(r, filter, search));
  pendingTxs = pendingTxs.filter((r) => matchesReview(r, filter, search));

  newTxs.sort((a, b) => compareRows(a, b, sort));
  pendingTxs.sort((a, b) => compareRows(a, b, sort));

  return { newTransactions: newTxs, pendingUpdates: pendingTxs };
}

/**
 * One entry per distinct account (first-seen / `reviewScope` order) with its
 * total row count (new + pending across all the account's sessions), for the
 * filter chips. Counts are over the UNFILTERED merge so the chips stay stable as
 * the user switches tabs / accounts.
 */
export function accountSummaries(sessions: SyncSession[]): AccountSummary[] {
  const order: string[] = [];
  const byId = new Map<string, AccountSummary>();
  for (const s of sessions) {
    let entry = byId.get(s.ynabAccountId);
    if (!entry) {
      entry = {
        ynabAccountId: s.ynabAccountId,
        accountName: s.ynabAccountName,
        provider: toProviderKey(s.provider),
        count: 0,
      };
      byId.set(s.ynabAccountId, entry);
      order.push(s.ynabAccountId);
    }
    entry.count += s.newTransactions.length + s.pendingUpdates.length;
  }
  return order.map((id) => byId.get(id)!);
}

/**
 * Un-ignore: `session` with the ignored row `rowId` moved back into its side's review array as
 * `pending` (rowId and everything the sync resolved for it kept), counts updated — or `null` when
 * no such row is ignored. Pure (never mutates `session`). The ONE implementation the restore
 * route writes to disk and the client store applies on screen, so the two cannot disagree.
 */
export function withIgnoredRowRestored(
  session: SyncSession,
  rowId: string
): { session: SyncSession; side: 'new' | 'pending' } | null {
  const ignored = session.ignoredRows ?? [];
  const entry = ignored.find((e) => e.row.rowId === rowId);
  if (!entry) return null;
  const ignoredRows = ignored.filter((e) => e !== entry);
  const newTransactions =
    entry.side === 'new'
      ? [...session.newTransactions, { ...entry.row, reviewStatus: 'pending' as const }]
      : session.newTransactions;
  const pendingUpdates =
    entry.side === 'pending'
      ? [...session.pendingUpdates, { ...entry.row, reviewStatus: 'pending' as const }]
      : session.pendingUpdates;
  return {
    side: entry.side,
    session: {
      ...session,
      newTransactions,
      pendingUpdates,
      ignoredRows,
      stats: {
        ...session.stats,
        new: newTransactions.length,
        pendingMatches: pendingUpdates.length,
        ignored: ignoredRows.length,
      },
    },
  };
}

/**
 * Un-ignore as the restore route does it and the client store mirrors it: in an open
 * review the row goes back as `pending` (`withIgnoredRowRestored`, `inReview: true`). In a
 * finished one (`isSessionDone`) nothing is ever imported from it again, so a revived row would
 * be useless there: the row only leaves the ignored list (`inReview: false`), and the next sync,
 * no longer held back by the ledger, offers it. `null` when no such row is ignored. Pure.
 */
export function withRowUnIgnored(
  session: SyncSession,
  rowId: string
): { session: SyncSession; side: 'new' | 'pending'; inReview: boolean } | null {
  if (!isSessionDone(session.status)) {
    const restored = withIgnoredRowRestored(session, rowId);
    return restored && { ...restored, inReview: true };
  }
  const ignored = session.ignoredRows ?? [];
  const entry = ignored.find((e) => e.row.rowId === rowId);
  if (!entry) return null;
  const ignoredRows = ignored.filter((e) => e !== entry);
  return {
    side: entry.side,
    inReview: false,
    session: { ...session, ignoredRows, stats: { ...session.stats, ignored: ignoredRows.length } },
  };
}
