/**
 * The import's last stage inside the session lock (DECISIONS #135): fold what YNAB
 * answered into the session's rows and status, and into the route's answer, and work out what
 * the captures will record once the session file is written. No I/O: it changes the session in
 * place, as a `mutateSession` callback does, and adds the confirmed rows to the progress record.
 */
import { agentOwnsPayee } from '@sync/agent-proposal';
import { providerKey } from '@sync/match-criteria';
import { toMilliunits } from '@sync/milliunits';
import { normalizePayeeName } from '@sync/payee-names';
import {
  decisionsForSession,
  ignoresForSession,
  type DecisionDraft,
  type IgnoreDraft,
} from '@sync/sync-decisions';
import {
  isSessionDone,
  type ImportRouteResponse,
  type SyncSession,
  type SyncSessionCandidate,
  type SyncSessionPendingUpdate,
} from '@sync/types';
import { importAttempt } from './attempt';
import type { BuiltCreates, CreatedRows } from './create-rows';
import type { ImportProgress } from './progress';
import type { PendingPartition, RowError } from './select-rows';

/** One learned payee rename: this bank description is this payee. */
export interface AliasPair {
  description: string;
  payeeName: string;
}

/** What the locked section hands the route: the answer, and what the captures record after the write. */
export interface ImportOutcome {
  body: ImportRouteResponse;
  /** The session as it was saved, and the rows' errors with their codes: for the log. */
  session: Pick<SyncSession, 'id' | 'ynabAccountId' | 'status'>;
  failures: RowError[];
  /** YNAB's ids of the rows an earlier, unanswered attempt had created: for the log. */
  confirmedIds: string[];
  aliasPairs: AliasPair[];
  drafts: DecisionDraft[];
  ignoreDrafts: IgnoreDraft[];
}

/** Everything the stages before the fold produced. */
export interface StageResults {
  /** The approved new rows that passed the gate, in session order. */
  newRows: SyncSessionCandidate[];
  /** The approved pending rows that passed the gate, in session order. */
  pendingRows: SyncSessionPendingUpdate[];
  pending: PendingPartition;
  built: BuiltCreates;
  created: CreatedRows;
  /** Every error, in the order the stages met them: the answer's `errors`. */
  errors: RowError[];
}

/** Mark the rows, set the status, and build the answer and the captures' input. */
export function foldImportResults(
  session: SyncSession,
  results: StageResults,
  progress: ImportProgress
): ImportOutcome {
  const marked = markRows(results);
  progress.created += marked.confirmedIds.length;
  progress.createdIds.push(...marked.confirmedIds);

  // ── Payee aliases — computed here, CAPTURED after the durable write. Reuse the
  // already-partitioned non-transfer sets (including the locked pending rows — a categoryLocked
  // row's payee rename is just as genuine as a regular row's, even though its category is
  // off-limits).
  const aliasPairs = learnableAliases([
    ...results.built.regular,
    ...results.pending.regular,
    ...results.pending.locked,
  ]);

  // ── The review's decisions (sync-decisions ledger) — likewise computed here, CAPTURED after
  // the durable write. Importing finishes a session just as much as closing it does, so it
  // records the same way, through the ONE derivation in `decisionsForSession`: every pending
  // update just imported becomes a reconciliation. Without it, an updated YNAB pending row —
  // still uncleared, still without an import_id, because the API refuses to set one on an
  // existing transaction — is re-offered on every subsequent sync. Rows the user Skipped become
  // IGNORES (never offered again; `ignoresForSession`), while an untriaged row records nothing
  // and comes back.
  const drafts = decisionsForSession(session, providerKey, toMilliunits);
  const ignoreDrafts = ignoresForSession(session, providerKey, toMilliunits);

  session.status = results.errors.length > 0 ? 'partially_imported' : 'imported';
  // When it finished: the retention rule's clock (DECISIONS #125).
  if (isSessionDone(session.status)) session.finishedAt = new Date().toISOString();
  session.importAttempts = [
    ...(session.importAttempts ?? []),
    importAttempt(progress, results.errors),
  ];

  const body: ImportRouteResponse = {
    created: progress.created,
    updated: progress.updated,
    errors: results.errors.map(({ rowId, error }) => ({ rowId, error })),
    duplicateImportIds: marked.duplicateImportIds,
    duplicateRowIds: marked.duplicateRowIds,
  };
  const { id, ynabAccountId, status } = session;
  return {
    body,
    session: { id, ynabAccountId, status },
    failures: results.errors,
    confirmedIds: marked.confirmedIds,
    aliasPairs,
    drafts,
    ignoreDrafts,
  };
}

/**
 * Mark each approved row with its outcome, and narrow the duplicate lists to the rows skipped.
 *
 * YNAB remembers import_ids even for a DELETED transaction — a create carrying one is
 * silently dropped (nothing created, no error, the id just comes back in
 * `duplicate_import_ids`). Such a row was NOT imported; `skipped` is the honest status. This is
 * deliberately NOT an error: nothing actually failed, so the session can still finish as
 * `imported`. A row new at sync time whose id YNAB holds is, in practice, one deleted in
 * YNAB, and its identifier never changes, so it used to cycle new → duplicate → skipped on every
 * sync with nothing said. `duplicateImportId` now makes `ignoresForSession` record it as an
 * ignore with `reason: 'duplicate_import_id'`: the next sync holds it under "Ignored", review
 * says why, and Un-ignore puts it back. The route never creates it without its import id (that
 * gives up YNAB's own dedup for the row; see decision 128).
 *
 * The exception is a row an earlier, unanswered batch create carried
 * (`createOutcomeUnknown`), never refused as a duplicate before, whose id the read-back found on
 * a live transaction in this account: that attempt created it, so it is imported and counted. A
 * duplicate answer alone would not do (see the read-back in ./create-rows.ts). One whose
 * read-back failed stays approved and marked, with its own error.
 */
function markRows({ newRows, pendingRows, built, created, errors }: StageResults): {
  /** YNAB's ids of the rows an earlier, unanswered attempt had created. */
  confirmedIds: string[];
  duplicateRowIds: string[];
  duplicateImportIds: string[];
} {
  const failedRowIds = new Set(errors.map((e) => e.rowId));
  const duplicateRows = new Set(created.duplicateRowIds);
  // One live copy confirms one row: two rows sharing an id need two copies.
  const liveIds = new Map([...created.liveIds].map(([importId, ids]) => [importId, [...ids]]));
  const confirmedIds: string[] = [];
  const confirmedLive = (t: SyncSessionCandidate): boolean => {
    const live = liveIds.get(built.rowImportId.get(t.rowId) ?? '')?.shift();
    if (live === undefined) return false;
    confirmedIds.push(live);
    return true;
  };

  const skippedDuplicates = new Set<string>();
  for (const t of newRows) {
    if (duplicateRows.has(t.rowId) && created.unconfirmable.has(t.rowId)) {
      // Unknown stays unknown: left approved, marked, and reported.
    } else if (
      duplicateRows.has(t.rowId) &&
      t.createOutcomeUnknown &&
      !t.duplicateImportId &&
      confirmedLive(t)
    ) {
      t.reviewStatus = 'imported';
      delete t.createOutcomeUnknown;
    } else if (duplicateRows.has(t.rowId)) {
      t.reviewStatus = 'skipped';
      // The IMPORT's skip, not the user's: `ignoresForSession` records it with its reason, and
      // review explains it (`importOutcomeNote`). Its outcome is known now.
      t.duplicateImportId = true;
      delete t.createOutcomeUnknown;
      skippedDuplicates.add(t.rowId);
    } else if (!failedRowIds.has(t.rowId) && !failedRowIds.has('batch-create')) {
      t.reviewStatus = 'imported';
      delete t.createOutcomeUnknown;
    }
  }
  for (const t of pendingRows) {
    if (!failedRowIds.has(t.rowId)) {
      t.reviewStatus = 'imported';
    }
  }

  // The two lists name exactly the rows skipped as duplicates and their ids, so they agree: a
  // confirmed row, or one left unknown, is in neither.
  return {
    confirmedIds,
    duplicateRowIds: created.duplicateRowIds.filter((rowId) => skippedDuplicates.has(rowId)),
    duplicateImportIds: created.duplicateImportIds.filter((importId) =>
      (built.importIdToRowIds.get(importId) ?? []).some((rowId) => skippedDuplicates.has(rowId))
    ),
  };
}

/**
 * The imported rows whose payee is a genuine rename of the bank description, so it
 * auto-resolves on the next sync (incl. non-substring). Rows whose payee came from a provider
 * RULE (payeeSource === 'rule') are excluded: the rule rewrote a GENERIC description (e.g. a
 * memo-extracted לטובת payee), and learning generic→specific would pre-label OTHER people's
 * transfers with this payee next sync. A payee an AI agent proposed and no person changed is
 * excluded too (DECISIONS #131): approving a row decides its import, not a standing rule for
 * every later sync, and an agent's guess must not become one. A person who changes the payee
 * makes it learnable.
 */
function learnableAliases(
  rows: Array<SyncSessionCandidate | SyncSessionPendingUpdate>
): AliasPair[] {
  return rows
    .filter(
      (t) =>
        t.reviewStatus === 'imported' &&
        t.payeeSource !== 'rule' &&
        !agentOwnsPayee(t) &&
        normalizePayeeName(t.payeeName) !== normalizePayeeName(t.provider.description)
    )
    .map((t) => ({ description: t.provider.description, payeeName: t.payeeName }));
}
