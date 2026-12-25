'use client';

import { create, type StoreApi } from 'zustand';
import { toast } from 'sonner';
import { isSessionDone } from '@sync/types';
import type {
  CloseRouteResponse,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
  RowUpdate,
  ReviewStatus,
  StoreNotice,
} from '@sync/types';
import {
  getMergedView,
  sectionTitle,
  getSessionView,
  gid as toGid,
  parseGid,
  withRowUnIgnored,
  type ReviewFilter,
  type ReviewSort,
  type TaggedCandidate,
  type TaggedPendingUpdate,
} from '@sync/review-merge';
import { rowIsApprovable, isAutoApprovable, composeRowUpdate } from '@sync/matcher';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import {
  buildPropagationSource,
  buildPropagationTargets,
  bulkCategoryFor,
  isFillTarget,
  propagationUpdate,
} from '@sync/category-propagation';
import { waitingSession, type WaitingCounts } from '@sync/waiting-session';
import type { FailedClose } from '@sync/review-notices';
import { normalizePayeeName } from '@sync/payee-names';
import { apiFetch, failureText } from '@/lib/api-fetch';
import {
  categoryRuleOfferFromRow,
  type CategoryRuleOfferInput,
} from '@/hooks/use-category-rule-offer';

/** Summary returned by GET /api/sessions */
export interface SessionSummary {
  id: string;
  createdAt: string;
  provider: string;
  /** Stable YNAB account UUID — the dashboard's join key. */
  ynabAccountId: string;
  ynabAccountName: string;
  status: SyncSession['status'];
  stats: SyncSession['stats'];
  /** Rows still waiting now; see `SyncSessionSummary.waiting`. */
  waiting?: WaitingCounts;
}

/** A transfer-target option for the review picker (from GET /api/ynab/accounts). */
export interface AccountOption {
  id: string;
  name: string;
  /** The account's transfer_payee_id — used as payee_id to create a transfer. */
  transferPayeeId: string;
}

export type FilterState = ReviewFilter;
export type SortState = ReviewSort;

/** What a category propagation actually did, for the caller's toast + undo. */
export interface PropagationOutcome {
  /** The category that was spread (as named in the source row). */
  categoryName: string;
  /** The rows that were filled, in apply order. */
  targets: Array<{ sessionId: string; rowId: string }>;
  /** Restore every filled row to the category + suggestion it had before. */
  undo: () => void;
}

/** What a bulk "Set category" did, for the caller's toast + undo. */
export interface BulkCategoryOutcome {
  /** The category that was set, as the picker named it. */
  categoryName: string;
  /** The rows that now carry it, in apply order. */
  applied: Array<{ sessionId: string; rowId: string }>;
  /** Selected rows that cannot take a category this way (`bulkCategoryFor`). */
  skipped: number;
  /** Eligible category-rule offers from the applied rows, before deduplication. */
  offers?: CategoryRuleOfferInput[];
  /** Restore every set row to the category + suggestion it had before. */
  undo: () => void;
}

type ReviewView = {
  filter: FilterState;
  sort: SortState;
  search: string;
  accountFilter: string | null;
};

const defaultView: ReviewView = {
  filter: { tab: 'all', type: 'all' },
  sort: { field: 'date', direction: 'asc' },
  search: '',
  accountFilter: null,
};

function restoreView(key: string, accounts: string[] = []): ReviewView {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as ReviewView | null;
    if (saved && typeof saved.search === 'string' && saved.filter?.tab && saved.sort?.field) {
      return {
        search: saved.search,
        filter: saved.filter,
        sort: saved.sort,
        accountFilter:
          saved.accountFilter && accounts.includes(saved.accountFilter)
            ? saved.accountFilter
            : null,
      };
    }
  } catch {
    // silent-ok: blocked storage or a damaged entry starts with the whole review.
  }
  return defaultView;
}

function changeView(state: SessionState, change: Partial<ReviewView>): ReviewView {
  const { filter, sort, search, accountFilter, viewKey } = state;
  const view = { filter, sort, search, accountFilter, ...change };
  if (viewKey) {
    try {
      sessionStorage.setItem(viewKey, JSON.stringify(view));
    } catch {
      // silent-ok: filters still work in memory when storage is blocked.
    }
  }
  return view;
}

interface SessionState {
  viewKey: string | null;
  collapsedSections: Set<string>;
  toggleSection: (title: string) => void;
  // Data
  sessions: SessionSummary[];
  activeSession: SyncSession | null;
  loading: boolean;
  error: string | null;
  /** Global transfer-target accounts for the review picker (fetched once). */
  transferAccounts: AccountOption[];
  /** Per-user preference: offer/fill original currency & instalment details in new row memos. */
  detailsInMemo: boolean;

  // Filter / sort / search
  filter: FilterState;
  sort: SortState;
  search: string;
  selectedRows: Set<string>;

  // ── Multi-account review — ADDITIVE, parallel to the
  //    single-session path. Single-session actions never touch these, so they
  //    cannot regress `/session/[id]`: that screen stays driven by the single
  //    `activeSession`; the review screen reads `activeSessions`. ──
  /** Full sessions loaded for the multi-account /review screen. */
  activeSessions: SyncSession[];
  /** ynabAccountIds the review is scoped to (drives "M accounts"). */
  reviewScope: string[];
  /** A single ynabAccountId to narrow the table to, or null = all accounts. */
  accountFilter: string | null;

  // Notification
  notification: string | null;

  // Data fetching
  fetchSessions: () => Promise<void>;
  fetchSession: (id: string) => Promise<void>;
  /** Load YNAB accounts for the transfer picker (idempotent — fetched once). */
  fetchTransferAccounts: () => Promise<void>;
  fetchPreferences: () => Promise<void>;
  setDetailsInMemo: (detailsInMemo: boolean) => Promise<void>;
  /**
   * Reload every session on screen (the single-session one, or /review's) and replace it in
   * place: no loading state, filter, sort, search and selection kept. The window-focus refresh
   * (`useRefreshOnFocus`), so a tab left open shows what an AI agent proposed meanwhile
   * (DECISIONS #131). Does nothing while a row or bulk write is in flight, so it never replaces
   * an optimistic row with the server's older copy; a failed reload keeps the screen as it is.
   */
  refreshLoadedSessions: () => Promise<void>;

  // Transaction actions
  /**
   * Patch one row: optimistic, then PATCH. Never rejects. Resolves true once the server saved the
   * patch; false when the session is not loaded or the server refused it (the row is then
   * reverted and the notification says why). A caller that acts on what it just wrote — category
   * propagation after a pick or an approval — goes on only on true: after a refusal the row
   * holds what it had before, not what the person chose.
   */
  updateTransaction: (
    sessionId: string,
    rowId: string,
    updates: RowUpdate,
    undo?: UndoWrite
  ) => Promise<boolean>;
  lastStatus: StatusAction | null;
  undoLastStatus: () => Promise<void>;

  /**
   * Spread the category of a just-approved row onto the other still-uncategorized rows for
   * the same expense, so a merchant YNAB has no history for is categorized once instead of
   * once per occurrence. Filled rows stay `pending` — this suggests, it does not decide.
   *
   * Resolves null when there is nothing to do (row gone, transfer, uncategorized, no
   * matches), so the caller can stay silent instead of toasting "applied to 0 rows".
   * Two calls for one row never run at once: the second waits for the first (`afterEarlierRun`).
   */
  propagateCategoryToSiblings: (
    sessionId: string,
    rowId: string
  ) => Promise<PropagationOutcome | null>;

  // Bulk actions
  /**
   * Set one category on every selected row of the single session that can take it
   * (`bulkCategoryFor`: pending, not a transfer or split, the category allowed for its amount).
   * Each row is written through its own PATCH, so every row rule still applies on the server.
   * Rows stay pending and the selection is KEPT, so Approve Selected can follow. Nothing is
   * propagated: the person chose these rows.
   */
  bulkSetCategorySelected: (
    sessionId: string,
    categoryId: string,
    categoryName: string
  ) => Promise<BulkCategoryOutcome>;
  bulkApproveCategorized: (sessionId: string) => Promise<void>;
  bulkApproveSelected: (sessionId: string) => Promise<void>;
  bulkSkipSelected: (sessionId: string) => Promise<void>;
  clearNotification: () => void;

  // Filter / sort / search
  setFilter: (filter: Partial<FilterState>) => void;
  setSort: (sort: SortState) => void;
  setSearch: (search: string) => void;
  toggleRowSelection: (rowId: string) => void;
  selectAllVisible: () => void;
  clearSelection: () => void;

  /**
   * Finish a review with nothing to import: POST /close for each session, which flips it to
   * `closed` so the account stops being flagged. Rows left un-imported are NOT suppressed —
   * the next sync offers them again. Sequential (mirrors the cross-account import loop; the
   * close route also serializes on one ledger file). Never throws: every session is
   * tried, and each that failed comes back in `failed` with its account name and the server's
   * text (or why the request got no answer), for the caller to show — a half-closed scope is
   * safe to retry, since closing is idempotent. `storeNotices` is what the closes said about
   * the ledger, in order, for the review notices (DECISIONS #134).
   */
  closeSessions: (
    sessionIds: string[]
  ) => Promise<{ storeNotices: StoreNotice[]; failed: FailedClose[] }>;

  /**
   * Un-ignore one row: POST /ignored/[rowId]/restore (drops its ledger ignore, moves it back into
   * review on disk), then apply the same pure move (`withRowUnIgnored`) to whichever loaded
   * session holds it. In a finished session the row only leaves the ignored list, and the
   * notification says the next sync offers it. A failure leaves the row ignored and
   * says why in the notification strip — never `error`, which on `/session/[id]` is the
   * full-page "Failed to load session".
   */
  restoreIgnoredRow: (sessionId: string, rowId: string) => Promise<void>;

  // Multi-account review actions
  /** Load the session WAITING per account (`waitingSession`: the latest, if not done) for the in-scope `accountIds`. */
  fetchSessionsForReview: (accountIds: string[]) => Promise<void>;
  setAccountFilter: (accountId: string | null) => void;
  /** Merged + filtered + sorted tagged rows across `activeSessions`. */
  getMergedTransactions: () => {
    newTransactions: TaggedCandidate[];
    pendingUpdates: TaggedPendingUpdate[];
  };
  /** Select-all over the merged visible rows, keyed by composite gid. */
  selectAllVisibleReview: () => void;
  bulkApproveSelectedReview: () => Promise<void>;
  bulkSkipSelectedReview: () => Promise<void>;
  /** `bulkSetCategorySelected` over the review's gid-keyed selection, across its sessions. */
  bulkSetCategorySelectedReview: (
    categoryId: string,
    categoryName: string
  ) => Promise<BulkCategoryOutcome>;
  approveHighConfidenceReview: () => Promise<void>;

  // Computed
  getFilteredTransactions: () => {
    newTransactions: SyncSessionCandidate[];
    pendingUpdates: SyncSessionPendingUpdate[];
  };
}

/**
 * Apply an optimistic row update, mirroring `applyRowUpdate`'s `resolvedPayeeName` capture so
 * a hand-edited payee is detected immediately in the browser without waiting for a refetch.
 */
function applyOptimisticRowUpdate<T extends SyncSessionCandidate | SyncSessionPendingUpdate>(
  t: T,
  updates: RowUpdate
): T {
  const resolvedPayeeName =
    updates.payeeName !== undefined &&
    t.resolvedPayeeName === undefined &&
    normalizePayeeName(updates.payeeName) !== normalizePayeeName(t.payeeName)
      ? t.payeeName
      : t.resolvedPayeeName;
  return resolvedPayeeName !== t.resolvedPayeeName
    ? { ...t, ...updates, resolvedPayeeName }
    : { ...t, ...updates };
}

/** Helper to find and update a row in the active session locally */
function updateRowInSession(session: SyncSession, rowId: string, updates: RowUpdate): SyncSession {
  return {
    ...session,
    newTransactions: session.newTransactions.map((t) =>
      t.rowId === rowId ? applyOptimisticRowUpdate(t, updates) : t
    ),
    pendingUpdates: session.pendingUpdates.map((t) =>
      t.rowId === rowId ? applyOptimisticRowUpdate(t, updates) : t
    ),
  };
}

function visibleIds(state: SessionState, merged: boolean): Set<string> {
  const open = (row: SessionRow) => !state.collapsedSections.has(sectionTitle(row, state.sort));
  if (merged) {
    const view = state.getMergedTransactions();
    return new Set(
      [...view.newTransactions, ...view.pendingUpdates]
        .filter(open)
        .map((row) => toGid(row.__sessionId, row.rowId))
    );
  }
  const view = state.getFilteredTransactions();
  return new Set(
    [...view.newTransactions, ...view.pendingUpdates].filter(open).map((row) => row.rowId)
  );
}

// Recompute at the click: edits and focus refreshes can hide a checked row too.
function visibleSelection(state: SessionState, merged: boolean): Set<string> {
  const visible = visibleIds(state, merged);
  return new Set([...state.selectedRows].filter((id) => visible.has(id)));
}

/**
 * Keep the server's approval policy, narrowing its sweep to the visible selection, or to the rows
 * on screen when nothing visible is checked. The selection is judged over the whole table, so an
 * account with no checked row approves nothing while another account has one.
 */
function approvalScope(state: SessionState, session: SyncSession, merged: boolean) {
  const selection = visibleSelection(state, merged);
  const { newTransactions, pendingUpdates } = getSessionView(session, state);
  const ids = new Set(
    [...newTransactions, ...pendingUpdates]
      .filter((row) => !state.collapsedSections.has(sectionTitle(row, state.sort)))
      .map((row) => row.rowId)
      .filter((id) => !selection.size || selection.has(merged ? toGid(session.id, id) : id))
  );
  // An explicit selection stays bounded even if another row arrives before the server writes.
  const wholeSession =
    selection.size === 0 &&
    ids.size === session.newTransactions.length + session.pendingUpdates.length;
  const scope = wholeSession ? {} : { rowIds: [...ids] };
  return { ids, scope };
}

/** Group a set of composite gids by owning sessionId → that session's bare rowIds. */
function groupGidsBySession(gids: Set<string>): Map<string, Set<string>> {
  const bySession = new Map<string, Set<string>>();
  for (const g of gids) {
    const { sessionId, rowId } = parseGid(g);
    const set0 = bySession.get(sessionId) ?? new Set<string>();
    set0.add(rowId);
    bySession.set(sessionId, set0);
  }
  return bySession;
}

/** What makes a row write an Undo: the server applies it only to the row as the action left it. */
interface UndoWrite {
  ifUnchanged: SessionRow;
  /** The server refused (409): the row or its session changed. The caller reloads and says so. */
  onConflict: (reason: string) => void;
}

/** JSON with every object's keys sorted: a reload may list an unchanged row's fields differently. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );
}

/** Save only the old status for restoration. The new row is a precondition, never a patch. */
interface BulkTouch {
  sessionId: string;
  rowId: string;
  before: ReviewStatus;
  after: SessionRow;
}

interface StatusAction {
  order: number;
  touches: BulkTouch[];
}

/** The wire body of `PATCH /api/sessions/[id]/transaction/bulk`. */
interface BulkBody {
  action: 'approve-categorized' | 'approve-selected' | 'skip-selected' | 'approve-auto-categorized';
  rowIds?: string[];
  /** The agent revision of every row the screen rendered with one, for an approving action. */
  agentRevisions?: Record<string, number>;
}

/**
 * The agent revisions this copy of a session holds (rows an AI agent changed, as the screen
 * rendered them). An approving bulk action sends them; the server refuses the action when a row
 * it would approve has a different one (DECISIONS #131).
 */
function agentRevisionsOf(session: SyncSession): { agentRevisions?: Record<string, number> } {
  const revisions: Record<string, number> = {};
  for (const row of [...session.newTransactions, ...session.pendingUpdates]) {
    if ((row.agentRevision ?? 0) > 0) revisions[row.rowId] = row.agentRevision ?? 0;
  }
  // Absent when there are none, so a session no agent touched sends the body it always did.
  return Object.keys(revisions).length > 0 ? { agentRevisions: revisions } : {};
}

/**
 * Row and bulk writes still in flight. A focus refresh waits for zero, so it never swaps an
 * optimistic row for the server's older copy. Module-level: the store is one per page.
 */
let writesInFlight = 0;

async function trackWrite<T>(write: () => Promise<T>): Promise<T> {
  writesInFlight++;
  try {
    return await write();
  } finally {
    writesInFlight--;
  }
}

/** Replace a session in whichever slice holds it (by id), leaving every other piece of state. */
function replaceLoaded(
  state: Pick<SessionState, 'activeSession' | 'activeSessions'>,
  fresh: SyncSession
): Pick<SessionState, 'activeSession' | 'activeSessions'> {
  return {
    activeSession: state.activeSession?.id === fresh.id ? fresh : state.activeSession,
    activeSessions: state.activeSessions.map((s) => (s.id === fresh.id ? fresh : s)),
  };
}

/** GET one session and put it on screen. False when that failed: the screen stays as it is. */
async function reloadLoaded(set: StoreApi<SessionState>['setState'], id: string): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/sessions/${id}`);
    if (!res.ok) return false;
    const fresh = (await res.json()) as SyncSession;
    set((state) => replaceLoaded(state, fresh));
    return true;
  } catch {
    // silent-ok: the caller says it when the screen is known to be old; a focus tries again.
    return false;
  }
}

/**
 * Show what the server holds of a session a row of which changed meanwhile. When that fails, say
 * that the screen is old after what the strip already says (`said`), which must stay readable.
 */
async function reloadStale(
  set: StoreApi<SessionState>['setState'],
  id: string,
  said: string
): Promise<void> {
  if (await reloadLoaded(set, id)) return;
  notify(
    set,
    `${said} This screen still shows the old values: reload the page.`,
    FAILURE_NOTICE_MS
  );
}

/** One bulk PATCH: the session it targets, its body, and the rows it optimistically flipped. */
interface BulkCall {
  sessionId: string;
  body: BulkBody;
  touches: BulkTouch[];
}

/** A bulk PATCH that did not land (non-2xx or a rejected fetch), with the reason. */
interface BulkFailure {
  call: BulkCall;
  message: string;
}

type SessionRow = SyncSessionCandidate | SyncSessionPendingUpdate;

/**
 * Flip every row matching `predicate` to `status`, recording each flipped row's previous status
 * so a failed PATCH can undo exactly those rows and nothing else (see `revertTouches`).
 */
function flipRows(
  session: SyncSession,
  predicate: (row: SessionRow) => boolean,
  status: ReviewStatus
): { session: SyncSession; touches: BulkTouch[] } {
  const touches: BulkTouch[] = [];
  const flip = <T extends SessionRow>(row: T): T => {
    // A row the server holds as `imported` is never flipped (the server skips it too), so the
    // optimistic update matches what the bulk route will actually do.
    if (row.reviewStatus === 'imported' || row.reviewStatus === status || !predicate(row))
      return row;
    const after = { ...row, reviewStatus: status };
    touches.push({ sessionId: session.id, rowId: row.rowId, before: row.reviewStatus, after });
    return after;
  };
  return {
    session: {
      ...session,
      newTransactions: session.newTransactions.map(flip),
      pendingUpdates: session.pendingUpdates.map(flip),
    },
    touches,
  };
}

/**
 * Restore each touched row's pre-bulk `reviewStatus` on whichever slice holds its session,
 * computed from the LIVE state `set((state) => …)` hands in — never from a snapshot taken when
 * the bulk started. Only `reviewStatus` is restored: a payee/category/memo edit that landed on
 * one of these rows while the PATCH was in flight is the user's, and stays.
 */
function revertTouches(
  state: Pick<SessionState, 'activeSession' | 'activeSessions'>,
  touches: BulkTouch[]
): Pick<SessionState, 'activeSession' | 'activeSessions'> {
  const bySession = new Map<string, Map<string, ReviewStatus>>();
  for (const t of touches) {
    const rows = bySession.get(t.sessionId) ?? new Map<string, ReviewStatus>();
    rows.set(t.rowId, t.before);
    bySession.set(t.sessionId, rows);
  }
  const restore = (session: SyncSession): SyncSession => {
    const rows = bySession.get(session.id);
    if (!rows) return session;
    const fix = <T extends SessionRow>(row: T): T => {
      const before = rows.get(row.rowId);
      return before === undefined ? row : { ...row, reviewStatus: before };
    };
    return {
      ...session,
      newTransactions: session.newTransactions.map(fix),
      pendingUpdates: session.pendingUpdates.map(fix),
    };
  };
  return {
    activeSession: state.activeSession ? restore(state.activeSession) : state.activeSession,
    activeSessions: state.activeSessions.map(restore),
  };
}

/**
 * The server's own refusal text from a non-2xx response, or null. Our routes answer through
 * `errorResponse`, whose `error` is a fixed string. The one exception is the income-only
 * message, which quotes a category NAME the client sent, so a body flagged
 * `disallowed_category` is not surfaced. Non-JSON, or no `error`, falls back to the caller's
 * status wording.
 */
async function serverErrorText(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    if (!body || typeof body !== 'object') return null;
    const { error, problems } = body as { error?: unknown; problems?: unknown };
    if (typeof error !== 'string' || error.length === 0 || error.length > 200) return null;
    if (
      Array.isArray(problems) &&
      problems.some((p) => (p as { kind?: unknown } | null)?.kind === 'disallowed_category')
    ) {
      return null;
    }
    return error;
  } catch {
    // silent-ok: the caller words the failure from the status.
    return null;
  }
}

/** One bulk PATCH. A non-2xx is a failure exactly like a rejected fetch. */
async function patchBulk(sessionId: string, body: BulkBody): Promise<void> {
  const res = await apiFetch(`/api/sessions/${sessionId}/transaction/bulk`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(failureText(res, await serverErrorText(res), 'Bulk update failed'));
  }
}

// A failure gets twice the summary's time on screen; still not permanent, so it cannot outlive
// the review or leak into the next one (the store is global — nothing else resets it).
const FAILURE_NOTICE_MS = 8000;
const NO_TRANSFER_ACCOUNTS = "Couldn't load your accounts, so no transfer can be picked";
const REOPEN_TO_RETRY = 'Open the list again to retry.';

/**
 * Fire the PATCH for every call — the caller has already applied the optimistic state — and for
 * each call that fails (non-2xx or a rejected fetch) revert ONLY the rows that call flipped,
 * against live state, then say so in the notification strip. Calls that succeeded keep their
 * optimistic state. Resolves once every call has settled. Never writes `error`: on the
 * single-session screen a truthy `error` IS the full-page "Failed to load session".
 */
async function runBulk(
  set: StoreApi<SessionState>['setState'],
  calls: BulkCall[],
  notReady?: number
): Promise<void> {
  const order = ++statusOrder;
  const outcomes = await trackWrite(() =>
    Promise.all(
      calls.map(async (call): Promise<BulkFailure | null> => {
        try {
          await patchBulk(call.sessionId, call.body);
          return null;
        } catch (err) {
          return { call, message: err instanceof Error ? err.message : String(err) };
        }
      })
    )
  );
  const failed = outcomes.filter((f): f is BulkFailure => f !== null);
  const saved = calls.flatMap((call, index) => (outcomes[index] === null ? call.touches : []));
  if (notReady !== undefined && !failed.length) notify(set, approveSummary(saved.length, notReady));
  offerStatusUndo({ order, touches: saved }, notReady);
  const first = failed[0];
  if (!first) return;
  set((state) =>
    revertTouches(
      state,
      failed.flatMap((f) => f.call.touches)
    )
  );
  const said = `Couldn't save changes (${first.message}) — those rows were reverted.`;
  notify(set, said, FAILURE_NOTICE_MS);
  // An agent proposed on a row since this screen loaded it: show what it wrote (DECISIONS #131).
  const stale = new Set(
    failed.filter((f) => f.message === STALE_ROW_MESSAGE).map((f) => f.call.sessionId)
  );
  await Promise.all([...stale].map((id) => reloadStale(set, id, said)));
}

/**
 * Show `text` in the notification strip for `ms`, clearing it only if it is STILL showing — a
 * failure text that replaced it meanwhile (`runBulk`) must not be wiped by an earlier timer.
 */
function notify(set: StoreApi<SessionState>['setState'], text: string, ms = 4000): void {
  set({ notification: text });
  setTimeout(() => set((s) => (s.notification === text ? { notification: null } : {})), ms);
}

/** The summary for BOTH "Approve selected" actions (single-session and multi-account review):
 *  what was approved and what was not ready. */
function approveSummary(ready: number, notReady: number): string {
  if (ready > 0 && notReady > 0) {
    return `Approved ${ready}, skipped ${notReady} not ready (no category or incomplete split)`;
  }
  if (ready > 0) return `Approved ${ready}`;
  return `No transactions approved — ${notReady} selected are not ready (no category or incomplete split)`;
}

// A slow confirmation for an earlier click must not replace the latest confirmed action.
let statusOrder = 0;
/** An id of its own for each action: sonner drops a new message that reuses the id of one that was
 *  just dismissed and is still leaving the screen. */
const statusToast = ({ order }: StatusAction): string => `review-status-${order}`;

function offerStatusUndo(action: StatusAction, notReady = 0): void {
  const { lastStatus, undoLastStatus } = useSessionStore.getState();
  const first = action.touches[0];
  if (!first || (lastStatus && lastStatus.order > action.order)) return;
  if (lastStatus) toast.dismiss(statusToast(lastStatus));
  useSessionStore.setState({ lastStatus: action });
  const count = action.touches.length;
  const description =
    first.after.reviewStatus === 'approved' ? approveSummary(count, notReady) : `Ignored ${count}`;
  toast.success(description, {
    id: statusToast(action),
    action: {
      label: 'Undo',
      onClick: () => {
        if (useSessionStore.getState().lastStatus === action) void undoLastStatus();
      },
    },
  });
}

/** GET a same-origin JSON endpoint; a non-2xx becomes "Failed to fetch <what>: <status>". */
async function getJson<T>(url: string, what: string): Promise<T> {
  const res = await apiFetch(url);
  if (!res.ok) throw new Error(failureText(res, null, `Failed to fetch ${what}`));
  return (await res.json()) as T;
}

/** A loaded row, wherever it is on screen: the review's sessions first, then the single one. */
function liveRow(
  state: Pick<SessionState, 'activeSession' | 'activeSessions'>,
  sessionId: string,
  rowId: string
): { session: SyncSession; row: SyncSessionCandidate | SyncSessionPendingUpdate } | null {
  const session =
    state.activeSessions.find((s) => s.id === sessionId) ??
    (state.activeSession?.id === sessionId ? state.activeSession : undefined);
  if (!session) return null;
  const row = [...session.newTransactions, ...session.pendingUpdates].find(
    (r) => r.rowId === rowId
  );
  return row ? { session, row } : null;
}

/**
 * Write a category patch onto each picked row in turn — the loop behind both category
 * propagation and the bulk "Set category". Each pick is decided against LIVE state just before
 * its write (`decide` returns the patch, or null to leave the row alone): every write awaits a
 * PATCH and the person keeps working meanwhile, so a row they set in the meantime must not be
 * overwritten. A write the server refused is reverted and reported by `updateTransaction` itself
 * and left out of `applied`, so the toast never claims it. `undo` restores each written row's
 * category and suggestion as they were before (which may have been a suggestion, not just an
 * empty cell).
 */
async function writeCategoryWithUndo<P extends { sessionId: string; rowId: string }>(
  get: StoreApi<SessionState>['getState'],
  picks: P[],
  decide: (
    row: SyncSessionCandidate | SyncSessionPendingUpdate,
    session: SyncSession,
    pick: P
  ) => RowUpdate | null
): Promise<{
  applied: Array<{ sessionId: string; rowId: string }>;
  skipped: number;
  undo: () => void;
}> {
  const applied: Array<{ sessionId: string; rowId: string }> = [];
  const previous: Array<{ sessionId: string; rowId: string; update: RowUpdate }> = [];
  let skipped = 0;

  for (const pick of picks) {
    const { sessionId, rowId } = pick;
    const live = liveRow(get(), sessionId, rowId);
    const patch = live ? decide(live.row, live.session, pick) : null;
    if (!live || !patch) {
      skipped += 1;
      continue;
    }
    const before: RowUpdate = {
      categoryId: live.row.categoryId,
      categoryName: live.row.categoryName,
      categorySuggestion: live.row.categorySuggestion,
    };
    if (!(await get().updateTransaction(sessionId, rowId, patch))) continue;
    previous.push({ sessionId, rowId, update: before });
    applied.push({ sessionId, rowId });
  }

  return {
    applied,
    skipped,
    undo: () => {
      for (const p of previous) void get().updateTransaction(p.sessionId, p.rowId, p.update);
    },
  };
}

/**
 * The propagation from each source row still running, by its `gid`. A pick spreads once its
 * PATCH saves and an Approve clicked right after spreads again once ITS PATCH saves, so on a slow
 * round-trip two runs from one row overlapped: each re-checked its targets against live state and
 * they split the siblings between them, two toasts each undoing half. A run from a row now waits
 * for the one before it, takes its targets only then, and finds nothing left to fill (a fill that
 * already holds the category is no work, `isFillTarget`): one toast, one Undo for every fill.
 */
const propagationRuns = new Map<string, Promise<void>>();

/**
 * The PATCH of each row still unanswered, by its `gid`: the next one for that row is sent only
 * after it. The server judges a PATCH against the row as it then stands, so an Approve that
 * overtook the category pick before it was demoted to `pending` under a screen saying approved.
 * A map of its own: a propagation run writes rows, so sharing one would deadlock it.
 */
const rowWrites = new Map<string, Promise<void>>();

/** Run `run` once the run queued before it under `key` in `queue` has ended; at once if none. */
function afterEarlierRun<T>(
  queue: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const earlier = queue.get(key);
  const result = earlier ? earlier.then(run) : run();
  const done = result.then(
    () => undefined,
    // silent-ok: the caller gets the failure from `result`; this only marks the end.
    () => undefined
  );
  queue.set(key, done);
  void done.then(() => {
    if (queue.get(key) === done) queue.delete(key);
  });
  return result;
}

/** `propagateCategoryToSiblings`, one run: its targets, written one by one with an Undo. */
async function propagateFromRow(
  get: StoreApi<SessionState>['getState'],
  sessionId: string,
  rowId: string
): Promise<PropagationOutcome | null> {
  // Which sessions are on screen? `activeSessions` is populated only by /review, and
  // `fetchSession` clears it — so "the review holds this session" is a reliable test.
  // Deliberately NOT narrowed by `accountFilter`: a hidden account must not be left with
  // rows the visible ones already got, and the count we report stays truthful. Only the
  // targets come from this snapshot; each write re-reads its row from the live store.
  const { activeSession, activeSessions } = get();
  const sessions = activeSessions.some((s) => s.id === sessionId)
    ? activeSessions
    : activeSession
      ? [activeSession]
      : [];
  const owner = sessions.find((s) => s.id === sessionId);
  if (!owner) return null;

  const row = [...owner.newTransactions, ...owner.pendingUpdates].find((r) => r.rowId === rowId);
  if (!row) return null;

  const source = buildPropagationSource(sessionId, row, owner.categories);
  if (!source) return null;

  const targets = buildPropagationTargets(source, sessions);
  if (targets.length === 0) return null;

  // Each fill is re-decided against live state right before its write (`isFillTarget`, the
  // same predicate that built `targets`): the pre-loop pass only vouches for the first one,
  // and overwriting a category the user chose meanwhile would send the wrong one to YNAB.
  const { applied, undo } = await writeCategoryWithUndo(get, targets, (live, _session, target) =>
    isFillTarget(source, live, target.sessionId, target.categoryId)
      ? propagationUpdate(source, target)
      : null
  );
  // No toast for work that didn't happen (every target claimed meanwhile, or refused).
  if (applied.length === 0) return null;

  return { categoryName: source.categoryName, targets: applied, undo };
}

/** The bulk "Set category" over the picked rows: those `bulkCategoryFor` accepts take it. */
async function setCategoryOnRows(
  get: StoreApi<SessionState>['getState'],
  picks: Array<{ sessionId: string; rowId: string }>,
  category: { categoryId: string; categoryName: string }
): Promise<BulkCategoryOutcome> {
  const offerByKey = new Map<string, CategoryRuleOfferInput>();
  const outcome = await writeCategoryWithUndo(get, picks, (row, session, pick) => {
    const patch = bulkCategoryFor(row, category, session.categories);
    if (!patch) return null;
    const offer = categoryRuleOfferFromRow({
      row,
      updates: patch,
      hasSplitSuggestion: Boolean(row.splitSuggestion),
    });
    if (offer) offerByKey.set(toGid(pick.sessionId, pick.rowId), offer);
    return patch;
  });
  const offers = outcome.applied
    .map((a) => offerByKey.get(toGid(a.sessionId, a.rowId)))
    .filter((o): o is CategoryRuleOfferInput => o !== undefined);
  return { categoryName: category.categoryName, ...outcome, offers };
}

export const useSessionStore = create<SessionState>((set, get) => ({
  // Initial state
  sessions: [],
  activeSession: null,
  loading: false,
  error: null,
  transferAccounts: [],
  detailsInMemo: false,
  ...defaultView,
  viewKey: null,
  collapsedSections: new Set(),
  toggleSection: (title) => {
    const collapsedSections = new Set(get().collapsedSections);
    if (collapsedSections.has(title)) collapsedSections.delete(title);
    else collapsedSections.add(title);
    set({ collapsedSections });
  },
  selectedRows: new Set(),
  activeSessions: [],
  reviewScope: [],
  notification: null,
  lastStatus: null,

  fetchSessions: async () => {
    set({ loading: true, error: null });
    try {
      const sessions = await getJson<SessionSummary[]>('/api/sessions', 'sessions');
      set({ sessions, loading: false });
    } catch (err) {
      set({ error: (err as Error).message, loading: false });
    }
  },

  fetchSession: async (id: string) => {
    set({ loading: true, error: null, lastStatus: null });
    try {
      const data = await getJson<SyncSession>(`/api/sessions/${id}`, 'session');
      // Drop any sessions left over from a previous /review visit. The two slices back
      // different screens (see the state comment), and `/review` re-fetches its own on
      // mount — but code that asks "which sessions are on screen?" (category propagation)
      // needs that invariant to actually hold, not just be documented.
      const viewKey = 'session:' + id;
      set({
        activeSession: data,
        activeSessions: [],
        loading: false,
        selectedRows: new Set(),
        collapsedSections: new Set(),
        viewKey,
        ...restoreView(viewKey),
      });
    } catch (err) {
      set({ error: (err as Error).message, loading: false });
    }
  },

  refreshLoadedSessions: async () => {
    if (writesInFlight > 0) return;
    const { activeSession, activeSessions } = get();
    const ids = new Set([
      ...(activeSession ? [activeSession.id] : []),
      ...activeSessions.map((s) => s.id),
    ]);
    await Promise.all([...ids].map((id) => reloadLoaded(set, id)));
  },

  fetchTransferAccounts: async () => {
    // Global (not per-session) → fetch once for the transfer picker. Non-critical: on
    // failure (e.g. op locked, no budget) the picker offers no transfer targets, and a notice
    // says why it is short. Opening it again tries again.
    // Never surface a global `error` here — the single-session screen renders that as a
    // fatal "Failed to load session", which would wrongly mask a working review.
    if (get().transferAccounts.length > 0) return;
    try {
      const res = await apiFetch('/api/ynab/accounts');
      if (!res.ok) {
        const text = failureText(res, null, NO_TRANSFER_ACCOUNTS);
        notify(set, `${text}. ${REOPEN_TO_RETRY}`, FAILURE_NOTICE_MS);
        return;
      }
      const transferAccounts = (await res.json()) as AccountOption[];
      if (Array.isArray(transferAccounts)) set({ transferAccounts });
    } catch {
      // silent-ok: the notice says it.
      notify(set, `${NO_TRANSFER_ACCOUNTS}. ${REOPEN_TO_RETRY}`, FAILURE_NOTICE_MS);
    }
  },

  fetchPreferences: async () => {
    try {
      const res = await apiFetch('/api/preferences');
      if (!res.ok) {
        notify(set, failureText(res, null, 'Could not load memo preference'), FAILURE_NOTICE_MS);
        return;
      }
      const prefs = (await res.json()) as { detailsInMemo?: unknown };
      if (typeof prefs.detailsInMemo === 'boolean') {
        set({ detailsInMemo: prefs.detailsInMemo });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify(set, `Could not load memo preference (${message})`, FAILURE_NOTICE_MS);
    }
  },

  setDetailsInMemo: async (detailsInMemo) => {
    const prev = get().detailsInMemo;
    set({ detailsInMemo });
    try {
      const res = await apiFetch('/api/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ detailsInMemo }),
      });
      if (!res.ok) {
        set({ detailsInMemo: prev });
        const text = await serverErrorText(res);
        notify(set, failureText(res, text, 'Could not save memo preference'), FAILURE_NOTICE_MS);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ detailsInMemo: prev });
      notify(set, `Could not save memo preference (${message})`, FAILURE_NOTICE_MS);
    }
  },

  updateTransaction: async (sessionId, rowId, updates, undo) => {
    const { activeSession, activeSessions } = get();

    // Route by sessionId: the single-session screen patches `activeSession`; the
    // multi-account review patches the matching session inside `activeSessions`.
    // (A session is only ever in one of the two — they back different screens.)
    const inActive = activeSession?.id === sessionId;
    const setIdx = activeSessions.findIndex((s) => s.id === sessionId);
    if (!inActive && setIdx === -1) return false; // session not loaded anywhere

    // Run `composeRowUpdate` ONCE, up front — before either the optimistic copy or the wire
    // body is built — so the two can never diverge. This is a convenience mirror of the
    // server's own authoritative call (`updateTransaction` in web/src/lib/session-store.ts,
    // which runs the SAME composition): heals a stale "Transfer : X" payee label left behind
    // when a patch exits transfer mode (see `healStaleTransferPayee`'s doc comment in
    // src/sync/matcher.ts for the full reproduction), then folds in `reviewStatus: 'pending'`
    // when the patch would otherwise leave an already-`approved` row un-importable
    // (clearing its only category, removing its split, dropping a transfer target) — so the
    // optimistic row and the PATCH body can't disagree with what the server is about to compute
    // for itself. This is a convenience mirror, not the enforcement point — a bypassed client (a
    // stale tab, a direct API call) is still caught server-side. Looked up from whichever slice
    // actually holds the session; if the row can't be found (shouldn't happen given the
    // inActive/setIdx check above), the patch is sent unchanged.
    //
    // `row` is only ever truthy when `sourceSession` is too (it's looked up FROM
    // `sourceSession` above) — one combined guard lets both narrow naturally instead of a
    // type-satisfying `sourceSession ? {...} : undefined` inside the truthy branch.
    const sourceSession = inActive ? activeSession : activeSessions[setIdx];
    const row = sourceSession
      ? (sourceSession.newTransactions.find((t) => t.rowId === rowId) ??
        sourceSession.pendingUpdates.find((t) => t.rowId === rowId))
      : undefined;
    const healedUpdates =
      row && sourceSession
        ? composeRowUpdate(row, updates, { categories: sourceSession.categories })
        : updates;
    const status = healedUpdates.reviewStatus;
    const action =
      !undo && row && row.reviewStatus !== status && (status === 'approved' || status === 'skipped')
        ? {
            order: ++statusOrder,
            touches: [
              { sessionId, rowId, before: row.reviewStatus, after: { ...row, ...healedUpdates } },
            ],
          }
        : null;

    // Snapshot for revert.
    const prevActive = activeSession;
    const prevSessions = activeSessions;

    // Optimistic patch.
    if (inActive && activeSession) {
      set({ activeSession: updateRowInSession(activeSession, rowId, healedUpdates) });
    }
    const loadedForReview = activeSessions[setIdx]; // undefined when setIdx is -1
    if (loadedForReview) {
      const next = activeSessions.slice();
      next[setIdx] = updateRowInSession(loadedForReview, rowId, healedUpdates);
      set({ activeSessions: next });
    }

    // An approval names the agent revision this screen rendered, so the server can refuse it when
    // an agent proposed on the row since (DECISIONS #131). Wire body only: nothing to show.
    const shownRevision = row?.agentRevision ?? 0;
    const wireBody =
      healedUpdates.reviewStatus === 'approved' && shownRevision > 0
        ? { ...healedUpdates, agentRevision: shownRevision }
        : healedUpdates;

    let conflict = false;
    try {
      // Tracked from now, not from when it is sent: a queued write is in flight too.
      await trackWrite(() =>
        afterEarlierRun(rowWrites, toGid(sessionId, rowId), async () => {
          const res = await apiFetch(`/api/sessions/${sessionId}/transaction/${rowId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...wireBody, undoIfUnchanged: undo?.ifUnchanged }),
          });
          if (!res.ok) {
            conflict = res.status === 409;
            throw new Error(
              failureText(res, await serverErrorText(res), 'Failed to update transaction')
            );
          }
        })
      );
    } catch (err) {
      // Revert + report happen together, in this one place — never `error`: on the
      // single-session screen a truthy `error` IS the full-page "Failed to load session",
      // which would wrongly turn a reverted row edit into a fatal screen (and `/review`
      // doesn't read `error` at all, so the failure would otherwise be silent there).
      const message = err instanceof Error ? err.message : String(err);
      // A refused inverse must not roll back other rows restored in parallel.
      if (undo && row) {
        set((state) =>
          revertTouches(state, [
            { sessionId, rowId, before: row.reviewStatus, after: undo.ifUnchanged },
          ])
        );
        if (conflict) {
          undo.onConflict(message);
          return false;
        }
      } else {
        set({ activeSession: prevActive, activeSessions: prevSessions });
      }
      const said = `Couldn't save changes (${message}) — the row was reverted.`;
      notify(set, said, FAILURE_NOTICE_MS);
      // The row changed since this screen loaded it: show what the agent wrote (DECISIONS #131).
      if (message === STALE_ROW_MESSAGE) await reloadStale(set, sessionId, said);
      return false;
    }
    if (action) offerStatusUndo(action);
    return true;
  },

  undoLastStatus: async () => {
    const action = get().lastStatus;
    if (!action) return;
    set({ lastStatus: null });
    toast.dismiss(statusToast(action));
    let restored = 0;
    let changed = 0;
    let failed = 0;
    const stale = new Map<string, string>();
    await Promise.all(
      action.touches.map(({ sessionId, rowId, before, after }) =>
        afterEarlierRun(propagationRuns, toGid(sessionId, rowId), async () => {
          const live = liveRow(get(), sessionId, rowId);
          // A focus refresh may have replaced even unchanged rows with fresh objects.
          if (
            !live ||
            isSessionDone(live.session.status) ||
            (live.row !== after && canonicalJson(live.row) !== canonicalJson(after))
          ) {
            changed++;
            return;
          }
          let conflict = false;
          const onConflict = (reason: string): void => {
            conflict = true;
            stale.set(sessionId, reason);
          };
          const saved = await get().updateTransaction(
            sessionId,
            rowId,
            { reviewStatus: before },
            { ifUnchanged: after, onConflict }
          );
          if (saved) restored++;
          else if (conflict) changed++;
          else failed++;
        })
      )
    );
    const summary = [`Restored ${restored}`];
    if (changed) summary.push(`skipped ${changed} changed row${changed === 1 ? '' : 's'}`);
    if (failed) summary.push(`${failed} failed`);
    if (failed) toast.error(summary.join(', '));
    else toast.success(summary.join(', '));
    // Once, after every write settled: a reload in between could show a row from before its restore.
    await Promise.all(
      [...stale].map(([id, reason]) =>
        reloadStale(set, id, `Some rows were not restored (${reason}).`)
      )
    );
  },

  propagateCategoryToSiblings: (sessionId, rowId) =>
    afterEarlierRun(propagationRuns, toGid(sessionId, rowId), () =>
      propagateFromRow(get, sessionId, rowId)
    ),

  bulkSetCategorySelected: async (sessionId, categoryId, categoryName) => {
    const { activeSession } = get();
    const selectedRows = visibleSelection(get(), false);
    const picks =
      activeSession?.id === sessionId
        ? [...activeSession.newTransactions, ...activeSession.pendingUpdates]
            .filter((r) => selectedRows.has(r.rowId))
            .map((r) => ({ sessionId, rowId: r.rowId }))
        : [];
    return setCategoryOnRows(get, picks, { categoryId, categoryName });
  },

  bulkApproveCategorized: async (sessionId) => {
    const { activeSession } = get();
    if (activeSession?.id !== sessionId) return;
    const { ids, scope } = approvalScope(get(), activeSession, false);
    if (!ids.size) return;
    const opts = { categories: activeSession.categories };
    const { session, touches } = flipRows(
      activeSession,
      (row) => ids.has(row.rowId) && row.reviewStatus === 'pending' && rowIsApprovable(row, opts),
      'approved'
    );
    set({ activeSession: session });
    await runBulk(set, [
      {
        sessionId,
        body: { action: 'approve-categorized', ...scope, ...agentRevisionsOf(activeSession) },
        touches,
      },
    ]);
  },

  bulkApproveSelected: async (sessionId) => {
    const { activeSession } = get();
    const selectedRows = visibleSelection(get(), false);
    if (!activeSession || selectedRows.size === 0) return;
    const opts = { categories: activeSession.categories };
    const { session, touches } = flipRows(
      activeSession,
      (row) => selectedRows.has(row.rowId) && rowIsApprovable(row, opts),
      'approved'
    );
    set({ activeSession: session, selectedRows: new Set() });
    // `touches` IS the approvable part of the selection — no second pass to count it.
    await runBulk(
      set,
      [
        {
          sessionId,
          body: {
            action: 'approve-selected',
            rowIds: [...selectedRows],
            ...agentRevisionsOf(activeSession),
          },
          touches,
        },
      ],
      selectedRows.size - touches.length
    );
  },

  bulkSkipSelected: async (sessionId) => {
    const { activeSession } = get();
    const selectedRows = visibleSelection(get(), false);
    if (!activeSession || selectedRows.size === 0) return;
    const { session, touches } = flipRows(
      activeSession,
      (row) => selectedRows.has(row.rowId),
      'skipped'
    );
    set({ activeSession: session, selectedRows: new Set() });
    await runBulk(set, [
      { sessionId, body: { action: 'skip-selected', rowIds: [...selectedRows] }, touches },
    ]);
  },

  closeSessions: async (sessionIds) => {
    const storeNotices: StoreNotice[] = [];
    const failed: FailedClose[] = [];
    // The account a session belongs to, as this screen shows it; its id when it is not loaded.
    const accountName = (id: string): string => {
      const { activeSession, activeSessions } = get();
      const loaded = [...activeSessions, ...(activeSession ? [activeSession] : [])];
      return loaded.find((s) => s.id === id)?.ynabAccountName ?? id;
    };
    for (const id of sessionIds) {
      try {
        const res = await apiFetch(`/api/sessions/${id}/close`, { method: 'POST' });
        if (!res.ok) {
          const message = failureText(res, await serverErrorText(res), 'Failed to finish review');
          failed.push({ sessionId: id, accountName: accountName(id), message });
          continue;
        }
        // silent-ok: the review is closed; an answer that is not JSON only has no notices.
        const body = (await res.json().catch(() => ({}))) as Partial<CloseRouteResponse>;
        storeNotices.push(...(body.storeNotices ?? []));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ sessionId: id, accountName: accountName(id), message });
      }
    }
    return { storeNotices, failed };
  },

  restoreIgnoredRow: async (sessionId, rowId) => {
    try {
      const res = await apiFetch(`/api/sessions/${sessionId}/ignored/${rowId}/restore`, {
        method: 'POST',
      });
      if (!res.ok) {
        // silent-ok: an answer that is not JSON has no text; failureText words it from the status.
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(failureText(res, body.error, 'Failed to restore the ignored row'));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify(set, `Couldn't restore the row (${message}).`, FAILURE_NOTICE_MS);
      return;
    }
    // The route's own pure move: back into review in an open session, only off the
    // ignored list in a finished one.
    let revived = true;
    const restore = (s: SyncSession): SyncSession => {
      if (s.id !== sessionId) return s;
      const next = withRowUnIgnored(s, rowId);
      if (!next) return s;
      revived = next.inReview;
      return next.session;
    };
    set((state) => ({
      activeSession: state.activeSession ? restore(state.activeSession) : state.activeSession,
      activeSessions: state.activeSessions.map(restore),
    }));
    // In a finished review the row just leaves the list, so say where it will be.
    if (!revived) {
      notify(set, 'Un-ignored. This review is finished, so the next sync offers the row again.');
    }
  },

  setFilter: (filter) => {
    set((state) => changeView(state, { filter: { ...state.filter, ...filter } }));
  },

  setSort: (sort) => {
    if (sort.groupByPayee !== get().sort.groupByPayee) set({ collapsedSections: new Set() });
    set(changeView(get(), { sort }));
  },

  setSearch: (search) => {
    set(changeView(get(), { search }));
  },

  toggleRowSelection: (rowId) => {
    set((state) => {
      const next = new Set(state.selectedRows);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return { selectedRows: next };
    });
  },

  clearNotification: () => {
    set({ notification: null });
  },

  selectAllVisible: () => {
    const ids = visibleIds(get(), false);
    const { selectedRows } = get();
    set({ selectedRows: [...ids].every((id) => selectedRows.has(id)) ? new Set() : ids });
  },

  clearSelection: () => {
    set({ selectedRows: new Set() });
  },

  // ── Multi-account review ────────────────────────────────

  fetchSessionsForReview: async (accountIds) => {
    set({ loading: true, error: null, lastStatus: null });
    try {
      const summaries = await getJson<SessionSummary[]>('/api/sessions', 'sessions');
      // The ONE rule the dashboard and sync plan also use (`waitingSession`): per account, the
      // latest session of any status, loaded only if it is not done. An older open session is
      // superseded (loading it would show every row twice, or resurrect stale rows after the
      // newer one is imported), and a done latest keeps the account out of the table and the
      // import loop (so it never hits a 409 on a benign re-entry).
      const wanted: SessionSummary[] = [];
      for (const id of new Set(accountIds)) {
        const s = waitingSession(summaries, { id });
        if (s) wanted.push(s);
      }
      const sessions = await Promise.all(
        wanted.map(async (s) => {
          const r = await apiFetch(`/api/sessions/${s.id}`);
          if (!r.ok) throw new Error(failureText(r, null, `Failed to fetch session ${s.id}`));
          return (await r.json()) as SyncSession;
        })
      );
      // reviewScope = the distinct accounts actually present (drives "M accounts"
      // and the chips), in arrival order.
      const reviewScope: string[] = [];
      for (const s of sessions) {
        if (!reviewScope.includes(s.ynabAccountId)) reviewScope.push(s.ynabAccountId);
      }
      // Keyed by the accounts asked for, not the sessions found: a finished or re-synced account
      // must not lose the filters of the same review address.
      const viewKey = 'review:' + JSON.stringify([...new Set(accountIds)].sort());
      set({
        activeSessions: sessions,
        reviewScope,
        viewKey,
        ...restoreView(viewKey, reviewScope),
        collapsedSections: new Set(),
        selectedRows: new Set(),
        loading: false,
      });
    } catch (err) {
      set({ error: (err as Error).message, loading: false });
    }
  },

  setAccountFilter: (accountId) => {
    set(changeView(get(), { accountFilter: accountId }));
  },

  getMergedTransactions: () => {
    const { activeSessions, filter, sort, search, accountFilter } = get();
    return getMergedView({ sessions: activeSessions, filter, sort, search, accountFilter });
  },

  selectAllVisibleReview: () => {
    const ids = visibleIds(get(), true);
    const { selectedRows } = get();
    set({ selectedRows: [...ids].every((id) => selectedRows.has(id)) ? new Set() : ids });
  },

  bulkApproveSelectedReview: async () => {
    const { activeSessions } = get();
    const selectedRows = visibleSelection(get(), true);
    if (activeSessions.length === 0 || selectedRows.size === 0) return;
    const bySession = groupGidsBySession(selectedRows);
    let notReady = 0;
    const calls: BulkCall[] = [];
    const next = activeSessions.map((s) => {
      const rowIds = bySession.get(s.id);
      if (!rowIds) return s;
      const opts = { categories: s.categories };
      const { session, touches } = flipRows(
        s,
        (row) => rowIds.has(row.rowId) && rowIsApprovable(row, opts),
        'approved'
      );
      // `touches` IS this session's approvable selection — no second pass to count it.
      notReady += rowIds.size - touches.length;
      // One bulk PATCH per session — each carries only THAT session's bare rowIds.
      calls.push({
        sessionId: s.id,
        body: { action: 'approve-selected', rowIds: [...rowIds], ...agentRevisionsOf(s) },
        touches,
      });
      return session;
    });
    set({ activeSessions: next, selectedRows: new Set() });
    await runBulk(set, calls, notReady);
  },

  bulkSkipSelectedReview: async () => {
    const { activeSessions } = get();
    const selectedRows = visibleSelection(get(), true);
    if (activeSessions.length === 0 || selectedRows.size === 0) return;
    const bySession = groupGidsBySession(selectedRows);
    const calls: BulkCall[] = [];
    const next = activeSessions.map((s) => {
      const rowIds = bySession.get(s.id);
      if (!rowIds) return s;
      const { session, touches } = flipRows(s, (row) => rowIds.has(row.rowId), 'skipped');
      calls.push({
        sessionId: s.id,
        body: { action: 'skip-selected', rowIds: [...rowIds] },
        touches,
      });
      return session;
    });
    set({ activeSessions: next, selectedRows: new Set() });
    await runBulk(set, calls);
  },

  bulkSetCategorySelectedReview: async (categoryId, categoryName) => {
    const { activeSessions } = get();
    const selectedRows = visibleSelection(get(), true);
    // Session order, then row order — the same order the table shows them in.
    const picks = activeSessions.flatMap((s) =>
      [...s.newTransactions, ...s.pendingUpdates]
        .filter((r) => selectedRows.has(toGid(s.id, r.rowId)))
        .map((r) => ({ sessionId: s.id, rowId: r.rowId }))
    );
    return setCategoryOnRows(get, picks, { categoryId, categoryName });
  },

  approveHighConfidenceReview: async () => {
    const { activeSessions, accountFilter } = get();
    if (activeSessions.length === 0) return;
    const calls: BulkCall[] = [];
    // Respect the active account chip: when filtered, apply only to that account.
    const next = activeSessions.map((s) => {
      if (accountFilter && s.ynabAccountId !== accountFilter) return s;
      const { ids, scope } = approvalScope(get(), s, true);
      if (!ids.size) return s;
      const { session, touches } = flipRows(
        s,
        (row) =>
          ids.has(row.rowId) &&
          row.reviewStatus === 'pending' &&
          isAutoApprovable(row, { categories: s.categories }),
        'approved'
      );
      calls.push({
        sessionId: s.id,
        body: { action: 'approve-auto-categorized', ...scope, ...agentRevisionsOf(s) },
        touches,
      });
      return session;
    });
    if (calls.length === 0) return;
    set({ activeSessions: next });
    await runBulk(set, calls);
  },

  getFilteredTransactions: () => {
    const { activeSession, filter, sort, search } = get();
    return getSessionView(activeSession, { filter, sort, search });
  },
}));
