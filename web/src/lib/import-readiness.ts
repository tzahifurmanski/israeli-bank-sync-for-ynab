import { rowIsApprovable } from '@sync/matcher';
import type { SyncSession, SyncSessionCandidate, SyncSessionPendingUpdate } from '@sync/types';

/**
 * Shared "is this approved row ACTUALLY ready to import" split, used by both
 * `ImportFooter` and `ImportDialog` so the two screens can never disagree about what "Import N"
 * means. `reviewStatus === 'approved'` alone is not enough — a later patch can leave an
 * already-approved row un-importable (its category cleared, its split removed, its transfer
 * target dropped) without changing its status; before this fix, both screens counted such a row
 * anyway (`approvedNew`/`approvedPending` were a bare `.filter(reviewStatus === 'approved')`),
 * the import route silently dropped it, and "Import 3" landed 2 with a green result.
 *
 * `approvedNew`/`approvedPending` are the rows genuinely ready (drives the Import button's
 * count, the create/update stats, and the net-amount sum); `notReady` is how many approved rows
 * across the scope are NOT — surfaced as its own stat/line instead of silently vanishing from
 * the count.
 */
export interface ImportReadiness {
  approvedNew: SyncSessionCandidate[];
  approvedPending: SyncSessionPendingUpdate[];
  notReady: number;
}

function isReady(
  session: Pick<SyncSession, 'categories'>,
  row: SyncSessionCandidate | SyncSessionPendingUpdate
): boolean {
  return (
    row.reviewStatus === 'approved' && rowIsApprovable(row, { categories: session.categories })
  );
}

/**
 * Sort one session's rows (either `newTransactions` or `pendingUpdates` — same approved/ready
 * split applies to both) into `approved`, returning how many approved-but-not-ready rows were
 * skipped. Shared by both calls below so the two arrays can't drift into two different rules.
 */
function collectReady<T extends SyncSessionCandidate | SyncSessionPendingUpdate>(
  session: Pick<SyncSession, 'categories'>,
  rows: T[],
  approved: T[]
): number {
  let notReady = 0;
  for (const t of rows) {
    if (t.reviewStatus !== 'approved') continue;
    if (isReady(session, t)) approved.push(t);
    else notReady++;
  }
  return notReady;
}

export function splitApprovedByReadiness(sessions: SyncSession[]): ImportReadiness {
  const approvedNew: SyncSessionCandidate[] = [];
  const approvedPending: SyncSessionPendingUpdate[] = [];
  let notReady = 0;

  for (const session of sessions) {
    notReady += collectReady(session, session.newTransactions, approvedNew);
    notReady += collectReady(session, session.pendingUpdates, approvedPending);
  }

  return { approvedNew, approvedPending, notReady };
}
