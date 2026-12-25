/**
 * The ONE rule for "which session is waiting for this account".
 *
 * The dashboard pill (`dashboard-view.ts`), the sync plan (`sync-plan.ts`) and `/review`
 * (`fetchSessionsForReview`) all answer that question, and used to answer it three ways. They
 * now share this module so they cannot drift.
 *
 * The rule: per account, take the LATEST session by `createdAt`, of ANY status. It waits only if
 * it is not done (`isSessionDone`). A new sync supersedes every older session of the account, so
 * an older open session never counts and is never loaded, and importing the newer session does
 * not resurrect it.
 *
 * Pure and dependency-free (no fs / Date.now), so the web app imports it via `@sync/*`.
 */

import type { DateWindow } from './sync-windows.js';
import {
  isSessionDone,
  type PartialSyncState,
  type SyncSession,
  type SyncSessionStatus,
} from './types.js';

/** The fields the rule reads from a session summary. */
export interface WaitingSessionInput {
  ynabAccountId: string;
  ynabAccountName: string;
  status: SyncSessionStatus;
  createdAt: string;
}

/** Rows of a session that still need the user: new transactions and pending updates. */
export interface WaitingCounts {
  new: number;
  pendingUpdates: number;
}

/**
 * Does `session` belong to `account`? By `ynabAccountId`; a session lacking an id (a summary
 * written before the id field existed) falls back to `ynabAccountName`. `/review` is scoped by
 * ids alone and passes no name, so for it an id-less session never joins.
 */
export function belongsToAccount(
  session: Pick<WaitingSessionInput, 'ynabAccountId' | 'ynabAccountName'>,
  account: { id: string; name?: string }
): boolean {
  if (session.ynabAccountId) return session.ynabAccountId === account.id;
  return account.name !== undefined && session.ynabAccountName === account.name;
}

/**
 * The LATEST session of `account`, of any status, or null. The one "latest per account"
 * derivation: `waitingSession` builds on it and the dashboard uses it for `lastSync` and
 * staleness. `createdAt` is ordered as a plain string (ISO timestamps sort correctly; a corrupt
 * one sorts lexically, as the dashboard always has). On an identical `createdAt` an open session
 * wins, so a tie can never hide work; otherwise the first one seen stays.
 */
export function latestSession<T extends WaitingSessionInput>(
  sessions: readonly T[],
  account: { id: string; name?: string }
): T | null {
  let latest: T | null = null;
  for (const s of sessions) {
    if (!belongsToAccount(s, account)) continue;
    if (!latest) {
      latest = s;
      continue;
    }
    const cmp = s.createdAt.localeCompare(latest.createdAt);
    if (cmp > 0 || (cmp === 0 && isSessionDone(latest.status) && !isSessionDone(s.status))) {
      latest = s;
    }
  }
  return latest;
}

/** The session waiting for `account`: its latest session, if that one is not done; else null. */
export function waitingSession<T extends WaitingSessionInput>(
  sessions: readonly T[],
  account: { id: string; name?: string }
): T | null {
  const latest = latestSession(sessions, account);
  return latest && !isSessionDone(latest.status) ? latest : null;
}

/**
 * Every account's waiting session, in input order: `waitingSession` for each distinct account the
 * summaries name (by `ynabAccountId`; a summary without an id, from before the field existed, by
 * its `ynabAccountName`). What `GET /api/sessions?waiting=1` serves, so a client with no account
 * list of its own (the review MCP server, DECISIONS #131) gets the same answer `/review` would.
 */
export function waitingSessions<T extends WaitingSessionInput>(sessions: readonly T[]): T[] {
  const seen = new Set<string>();
  const waiting: T[] = [];
  for (const s of sessions) {
    const key = s.ynabAccountId ? `id:${s.ynabAccountId}` : `name:${s.ynabAccountName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const account = s.ynabAccountId ? { id: s.ynabAccountId } : { id: '', name: s.ynabAccountName };
    const found = waitingSession(sessions, account);
    if (found) waiting.push(found);
  }
  return waiting;
}

/**
 * Rows still waiting in a full session: every row not yet `imported`. A SKIPPED row still counts:
 * skipping every row must not calm the account until the user closes the session ("Finish
 * review"), the stuck-review rule `closed` exists for. What stops counting is a row that already
 * reached YNAB, so a partially imported session reads what is left, not its sync-time total.
 */
export function countWaitingRows(
  session: Pick<SyncSession, 'newTransactions' | 'pendingUpdates'>
): WaitingCounts {
  const waits = (r: { reviewStatus: string }): boolean => r.reviewStatus !== 'imported';
  return {
    new: session.newTransactions.filter(waits).length,
    pendingUpdates: session.pendingUpdates.filter(waits).length,
  };
}

/**
 * What stays of an older open session once a partly synced one exists: everything but its waiting
 * rows dated in the windows that one did fetch. Those are in the newer session, and a row without
 * a bank identifier has no `import_id` to stop YNAB taking it twice. Null when it holds no waiting
 * row of the missing dates, so there is nothing to keep it open for. Pure.
 */
export function withoutRowsFetchedAgain(
  session: SyncSession,
  { succeededWindows, missingWindows }: PartialSyncState
): SyncSession | null {
  const waitsIn =
    (windows: readonly DateWindow[]) =>
    (r: { reviewStatus: string; provider: { date: string } }): boolean =>
      r.reviewStatus !== 'imported' &&
      windows.some((w) => r.provider.date >= w.start && r.provider.date <= w.end);
  const isMissing = waitsIn(missingWindows);
  if (![...session.newTransactions, ...session.pendingUpdates].some(isMissing)) return null;
  const fetchedAgain = waitsIn(succeededWindows);
  const newTransactions = session.newTransactions.filter((r) => !fetchedAgain(r));
  const pendingUpdates = session.pendingUpdates.filter((r) => !fetchedAgain(r));
  return {
    ...session,
    newTransactions,
    pendingUpdates,
    stats: {
      ...session.stats,
      new: newTransactions.length,
      pendingMatches: pendingUpdates.length,
    },
  };
}

/**
 * The waiting counts of a summary: the live `waiting` field `listSyncSessions` computes, else the
 * sync-time `stats` for a summary that does not carry it.
 */
export function waitingCountsOf(summary: {
  stats: { new: number; pendingMatches: number };
  waiting?: WaitingCounts;
}): WaitingCounts {
  return (
    summary.waiting ?? { new: summary.stats.new, pendingUpdates: summary.stats.pendingMatches }
  );
}
