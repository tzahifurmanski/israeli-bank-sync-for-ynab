import { NextResponse } from 'next/server';
import { mutateSession } from '@/lib/session-store';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonBody } from '@/lib/api-errors';
import {
  isAgentRevision,
  isPlainObject,
  MAX_BULK_ROW_IDS,
  MAX_ID_LENGTH,
} from '@/lib/sanitize-row-update';
import { assertSessionOpen } from '@/lib/row-patch';
import type {
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from '@sync/types';
import { rowIsApprovable, isAutoApprovable } from '@sync/matcher';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';

type BulkAction =
  | 'approve-auto-categorized'
  | 'approve-categorized'
  | 'skip-uncategorized'
  | 'approve-selected'
  | 'skip-selected';

/**
 * `categories` is the session's own category snapshot, threaded into every
 * `rowIsApprovable`/`isAutoApprovable` call so a "complete" split whose lines include an
 * income-only category is never waved through by a bulk action — the same policy the row PATCH
 * route and the import route now enforce. Because it comes from the session, this must be built
 * INSIDE `mutateSession`'s callback (where `session.categories` is available), not before the
 * lock the way the action/rowIds validation above it still is.
 */
function getPredicateAndStatus(
  action: BulkAction,
  categories: SyncSessionCategory[],
  rowIds?: string[]
): {
  predicate: (row: SyncSessionCandidate | SyncSessionPendingUpdate) => boolean;
  reviewStatus: 'approved' | 'skipped';
} {
  const rowIdSet = rowIds ? new Set(rowIds) : null;
  const opts = { categories };
  const { predicate, reviewStatus } = rulesFor(action, rowIdSet, opts);
  // A row that already reached YNAB is never touched by a bulk action, whatever its predicate
  // says: flipping it to `skipped` would make the next capture IGNORE a row that is in YNAB, and
  // back to `approved` would send it again on the next import.
  return {
    predicate: (row) => row.reviewStatus !== 'imported' && predicate(row),
    reviewStatus,
  };
}

function rulesFor(
  action: BulkAction,
  rowIdSet: Set<string> | null,
  opts: { categories: SyncSessionCategory[] }
): {
  predicate: (row: SyncSessionCandidate | SyncSessionPendingUpdate) => boolean;
  reviewStatus: 'approved' | 'skipped';
} {
  switch (action) {
    case 'approve-auto-categorized':
      // Shared `isAutoApprovable` (not a hand-rolled re-derivation) — it requires
      // `rowIsApprovable` FIRST, so a transfer/locked-split/incomplete-split row can never be
      // waved through here. A hand-rolled equivalent that skipped that gate is literally how
      // 8 rows with an unusable ("Split" pseudo-)category got bulk-approved and imported on
      // 2026-07-24.
      return {
        predicate: (row) => row.reviewStatus === 'pending' && isAutoApprovable(row, opts),
        reviewStatus: 'approved',
      };
    case 'approve-categorized':
      // A transfer row takes no category but is still ready to approve.
      return {
        predicate: (row) => row.reviewStatus === 'pending' && rowIsApprovable(row, opts),
        reviewStatus: 'approved',
      };
    case 'skip-uncategorized':
      // Never skip a transfer (no category, but ready) — only genuinely unready rows.
      return {
        predicate: (row) => row.reviewStatus === 'pending' && !rowIsApprovable(row, opts),
        reviewStatus: 'skipped',
      };
    case 'approve-selected':
      return {
        predicate: (row) =>
          rowIdSet !== null && rowIdSet.has(row.rowId) && rowIsApprovable(row, opts),
        reviewStatus: 'approved',
      };
    case 'skip-selected':
      return {
        predicate: (row) => rowIdSet?.has(row.rowId) ?? false,
        reviewStatus: 'skipped',
      };
  }
}

/**
 * `agentRevisions` from a bulk body: absent is none; otherwise an object of at most
 * `MAX_BULK_ROW_IDS` row ids, each mapped to a whole number, 0 or more (400 otherwise).
 */
function parseAgentRevisions(raw: unknown): Map<string, number> {
  if (raw === undefined) return new Map();
  if (
    !isPlainObject(raw) ||
    Object.keys(raw).length > MAX_BULK_ROW_IDS ||
    !Object.entries(raw).every(
      ([rowId, rev]) => rowId.length <= MAX_ID_LENGTH && isAgentRevision(rev)
    )
  ) {
    throw new ApiError(
      400,
      `agentRevisions must map at most ${MAX_BULK_ROW_IDS} row ids to whole numbers, 0 or more`
    );
  }
  return new Map(Object.entries(raw as Record<string, number>));
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'PATCH /api/sessions/[id]/transaction/bulk', async () => {
    try {
      const { id } = await params;

      const raw = await parseJsonBody(request);
      if (!isPlainObject(raw)) {
        throw new ApiError(400, 'Invalid request body');
      }

      const validActions: BulkAction[] = [
        'approve-auto-categorized',
        'approve-categorized',
        'skip-uncategorized',
        'approve-selected',
        'skip-selected',
      ];

      // Never echo the received action back into the message — it's attacker input.
      const action = raw.action;
      if (typeof action !== 'string' || !validActions.includes(action as BulkAction)) {
        throw new ApiError(400, `Invalid action. Must be one of: ${validActions.join(', ')}`);
      }

      // Validate rowIds for selected-row actions: strings, each short, and not unboundedly many.
      const rowIdsRaw = raw.rowIds;
      if (
        (action === 'approve-selected' || action === 'skip-selected') &&
        (!Array.isArray(rowIdsRaw) ||
          rowIdsRaw.length > MAX_BULK_ROW_IDS ||
          !rowIdsRaw.every((rowId) => typeof rowId === 'string' && rowId.length <= MAX_ID_LENGTH))
      ) {
        throw new ApiError(
          400,
          `rowIds must be an array of at most ${MAX_BULK_ROW_IDS} strings of at most ${MAX_ID_LENGTH} characters for selected actions`
        );
      }
      const rowIds = rowIdsRaw as string[] | undefined;

      // The agent revisions the screen rendered, by row (DECISIONS #131). Optional; a row the
      // action would approve that carries a revision must be named here with that revision.
      const agentRevisions = parseAgentRevisions(raw.agentRevisions);

      const updated = await mutateSession(id, (session) => {
        // A finished session is immutable. Checked under the lock, on the session just read.
        assertSessionOpen(session);
        // Built from `session.categories` — see `getPredicateAndStatus`'s doc
        // comment for why this can't happen before the lock the way action/rowIds validation did.
        const { predicate, reviewStatus } = getPredicateAndStatus(
          action as BulkAction,
          session.categories,
          rowIds
        );
        const changing = [...session.newTransactions, ...session.pendingUpdates].filter(
          (t) => t.reviewStatus !== reviewStatus && predicate(t)
        );

        // A stale tab: the action would approve a row an agent changed since the screen loaded it.
        // Refuse the whole request, before any row changes; the screen reloads and shows it.
        if (
          reviewStatus === 'approved' &&
          changing.some(
            (t) => (t.agentRevision ?? 0) > 0 && agentRevisions.get(t.rowId) !== t.agentRevision
          )
        ) {
          throw new ApiError(409, STALE_ROW_MESSAGE);
        }

        // `updated` counts rows that actually CHANGED, not rows that matched.
        for (const t of changing) t.reviewStatus = reviewStatus;
        return changing.length;
      });

      return NextResponse.json({ updated });
    } catch (error) {
      return errorResponse(error, 'Failed to bulk update transactions', {
        notFound: 'Session not found',
      });
    }
  });
}
