/**
 * The one rule for "this account has a waiting review session that still holds rows": its rows
 * are not in YNAB yet, so its balance cannot match. The balance check refuses such an account
 * before any sign-in (DECISIONS #155) and a reconcile commit refuses it too (DECISIONS #156);
 * both ask here, so the two cannot drift.
 */
import { waitingSession, waitingCountsOf, type WaitingSessionInput } from '@sync/waiting-session';
import type { WaitingCounts } from '@sync/waiting-session';
import { listSessions } from './session-store';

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

/** `hasWaitingRows` over the sessions on disk now. */
export async function accountHasWaitingRows(ynabAccountId: string): Promise<boolean> {
  return hasWaitingRows(await listSessions(), ynabAccountId);
}
