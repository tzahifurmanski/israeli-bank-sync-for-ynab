/**
 * The retention rule for session files (DECISIONS #125). A session file holds the bank
 * rows of one sync in plain text. Removing old ones is OPT-IN: with
 * `YNAB_SYNC_SESSION_RETENTION_DAYS` unset or `0`, nothing is ever removed. Set to a number of
 * days, a FINISHED session is removed once nothing needs it.
 *
 * Only a file whose name is its id (`<id>.json`) takes part: a file that claims another id (a
 * stray, or a Finder copy such as `<id> copy.json`) is never offered and never ranked, so it can
 * neither be removed nor push a real session out of the kept set.
 *
 * A session may be removed only when ALL of these hold:
 *   1. it is finished (`isSessionDone`: imported or closed) — an open review is never removed;
 *   2. it is not the newest session of its account, of any status (`latestSession`): the
 *      dashboard reads that one for "last synced" and `waitingSession` for what waits;
 *   3. it is not one of its account's `KEEP_LATEST_FINISHED_PER_ACCOUNT` newest finished
 *      sessions, so the recent history in `/sessions` stays;
 *   4. it carries an account id (a summary written before ids existed is never removed: the
 *      dashboard may still join it by name);
 *   5. it finished `days` or more ago (`YNAB_SYNC_SESSION_RETENTION_DAYS`; unset or 0 keeps
 *      every session forever, and 90 is only the suggested value). This one is checked again under the session's lock, against the
 *      file as it is then (`web/src/lib/session-store.ts`).
 *
 * Pure: the listing, the clock and the file times are passed in. The removal itself, under the
 * session store's lock, is `pruneFinishedSessions` in `web/src/lib/session-store.ts`, the one
 * caller.
 */

import { latestSession, type WaitingSessionInput } from './waiting-session.js';
import { isSessionDone } from './types.js';

/** The environment variable that sets the retention window, in days. */
export const SESSION_RETENTION_ENV = 'YNAB_SYNC_SESSION_RETENTION_DAYS';

/** The value the docs and the warning suggest. Never applied unless the owner sets it. */
export const SUGGESTED_SESSION_RETENTION_DAYS = 90;

/** The largest window accepted (100 years); above it is a typo. */
export const MAX_SESSION_RETENTION_DAYS = 36_500;

/** However old they are, each account keeps this many of its newest finished sessions. */
export const KEEP_LATEST_FINISHED_PER_ACCOUNT = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The window in days, or `null` to remove nothing; `warning` when the value was refused. */
export interface RetentionSetting {
  days: number | null;
  warning?: string;
}

/**
 * Read the retention window from the variable's raw value. Unset, blank or `0` is OFF: nothing is
 * removed, as before the rule existed (deleting is permanent, so the owner turns it on). A whole
 * number from 1 to `MAX_SESSION_RETENTION_DAYS` is that many days. Anything else removes NOTHING
 * and says why.
 */
export function parseRetentionDays(raw: string | undefined): RetentionSetting {
  const value = raw?.trim() ?? '';
  if (value === '') return { days: null };
  if (/^\d{1,6}$/.test(value)) {
    const days = Number(value);
    if (days === 0) return { days: null };
    if (days <= MAX_SESSION_RETENTION_DAYS) return { days };
  }
  return {
    days: null,
    warning:
      `${SESSION_RETENTION_ENV}=${JSON.stringify(value.slice(0, 40))} is not a whole number of ` +
      `days from 0 to ${MAX_SESSION_RETENTION_DAYS}, so no session is removed. Set a number of ` +
      `days (for example ${SUGGESTED_SESSION_RETENTION_DAYS}) to remove finished sessions that ` +
      `long after they finished, or unset it (or 0) to keep every session.`,
  };
}

/** When a finished session finished: its recorded `finishedAt`, else its file's modification time. */
export function finishedAtMs(session: { finishedAt?: string }, fileModifiedMs: number): number {
  const recorded = session.finishedAt === undefined ? NaN : Date.parse(session.finishedAt);
  return Number.isFinite(recorded) ? recorded : fileModifiedMs;
}

/** Whether a session that finished at `finishedMs` has been finished for `days` days at `nowMs`. */
export function isPastRetention(finishedMs: number, nowMs: number, days: number): boolean {
  return nowMs - finishedMs >= days * DAY_MS;
}

export type RetentionCandidateInput = WaitingSessionInput & {
  id: string;
  superseded?: boolean;
  hasImportedRows?: boolean;
};

/**
 * The sessions rules 1–4 allow removing, from a listing. Rule 5 (the window) is the caller's,
 * under the lock. Each account is its `ynabAccountId`.
 */
export function pruneCandidates<T extends RetentionCandidateInput>(
  sessions: readonly T[],
  keepLatestFinished: number = KEEP_LATEST_FINISHED_PER_ACCOUNT
): T[] {
  const byAccount = new Map<string, T[]>();
  for (const s of sessions) {
    if (!s.ynabAccountId) continue; // rule 4
    const group = byAccount.get(s.ynabAccountId) ?? [];
    group.push(s);
    byAccount.set(s.ynabAccountId, group);
  }

  const candidates: T[] = [];
  for (const [accountId, group] of byAccount) {
    const newest = latestSession(group, { id: accountId }); // rule 2
    const finished = group
      .filter((s) => isSessionDone(s.status)) // rule 1
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    // Superseded sessions with no imported row were never reviewed; leave them out of the
    // kept-three ranking so regular unreviewed syncs do not evict real imported history.
    const kept = new Set(
      finished.filter((s) => !(s.superseded && !s.hasImportedRows)).slice(0, keepLatestFinished)
    ); // rule 3
    for (const s of finished) {
      if (s !== newest && !kept.has(s)) candidates.push(s);
    }
  }
  return candidates;
}

/** A listed session file: its summary, and the id its FILE NAME gives. */
export type RetentionEntry = RetentionCandidateInput & { fileId: string };

/**
 * The candidates rules 1–4 allow, from a listing of files, and how many files were passed over
 * because the id inside them is not their name (`strays`). Those never take part: not offered,
 * not counted as an account's newest, not ranked among its kept finished sessions. Should two
 * files still share an id, none of them takes part either.
 */
export function retentionCandidates<T extends RetentionEntry>(
  entries: readonly T[],
  keepLatestFinished: number = KEEP_LATEST_FINISHED_PER_ACCOUNT
): { candidates: T[]; strays: number } {
  const named = entries.filter((e) => e.id === e.fileId);
  const perId = new Map<string, number>();
  for (const e of named) perId.set(e.id, (perId.get(e.id) ?? 0) + 1);
  const unique = named.filter((e) => perId.get(e.id) === 1);
  return {
    candidates: pruneCandidates(unique, keepLatestFinished),
    strays: entries.length - unique.length,
  };
}
