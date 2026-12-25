/**
 * The one rule for "this account has a waiting review session that still holds rows": its rows
 * are not in YNAB yet, so its balance cannot match. The balance check refuses such an account
 * before any sign-in (DECISIONS #155) and a reconcile commit refuses it too (DECISIONS #157);
 * both ask here, so the two cannot drift.
 */
import { waitingSession, waitingCountsOf, type WaitingSessionInput } from '@sync/waiting-session';
import type { WaitingCounts } from '@sync/waiting-session';
import { ApiError } from './api-errors';
import { readSessions } from './session-store';

/** What the rule reads from a session summary. */
type WaitingSummary = WaitingSessionInput & {
  stats: { new: number; pendingMatches: number };
  waiting?: WaitingCounts;
};

/**
 * True when the account's waiting session (the latest, if not done) still has new rows or
 * pending updates. A waiting session with none left is not a reason to refuse.
 */
export function hasWaitingRows(
  summaries: readonly WaitingSummary[],
  ynabAccountId: string
): boolean {
  const waiting = waitingSession(summaries, { id: ynabAccountId });
  if (!waiting) return false;
  const counts = waitingCountsOf(waiting);
  return counts.new + counts.pendingUpdates > 0;
}

const NAMED_FILES = 3;

/**
 * A session file that cannot be read may hold this account's waiting review, so "nothing waits"
 * is not known. The answer names the files, which end in a card's digits; the log does not, since
 * each one already has its own `session.file_skipped` record.
 */
function unreadableSessions(files: readonly string[]): ApiError {
  const named = files.slice(0, NAMED_FILES).map((file) => `data/sessions/${file}`);
  const more = files.length - named.length;
  const list = named.join(', ') + (more > 0 ? ` and ${more} more` : '');
  return new ApiError(
    409,
    `Nothing was reconciled: the app cannot read ${list}, which may hold a review still waiting for this account. Repair it or move it out of that folder, then try again.`,
    { reason: 'sessionUnreadable' },
    { logAs: `${files.length} session file(s) cannot be read, so a waiting review may be missed` }
  );
}

/**
 * `hasWaitingRows` over the sessions on disk now, for a reconcile commit. It never answers "no"
 * while a session file cannot be read: it throws a 409 (`sessionUnreadable`) naming the file.
 */
export async function accountHasWaitingRows(ynabAccountId: string): Promise<boolean> {
  const { sessions, skipped } = await readSessions();
  if (hasWaitingRows(sessions, ynabAccountId)) return true;
  if (skipped.length > 0) throw unreadableSessions(skipped);
  return false;
}
