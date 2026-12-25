/**
 * The import's new-row stage (DECISIONS #135): build the create bodies, send them in
 * ONE batch, and, when YNAB answers "duplicate" for a row an earlier unanswered attempt carried,
 * read the account back to tell a row that attempt created from one deleted in YNAB.
 *
 * `buildCreates` is pure. `createNewRows` calls YNAB through the client it is handed, which the
 * route takes inside the session lock, and records what YNAB accepted in the route's
 * `ImportProgress` at the moment it does, so a session save that fails later can say so.
 */
import { isYnabRefusal, type YnabClient } from '@ynab-client';
import { describeError } from '@/lib/api-errors';
import { getBudgetId } from '@/lib/budget-id';
import {
  toYnabTransactions,
  toYnabTransferTransactions,
  type CategorizedTransaction,
  type TransferTransaction,
} from '@sync/ynab-payloads';
import type {
  ProviderTransaction,
  SyncSession,
  SyncSessionCandidate,
  YnabCreateTransaction,
} from '@sync/types';
import { logAccepted } from './attempt';
import type { ImportProgress } from './progress';
import type { RowError } from './select-rows';

/**
 * The bank row carrying the review's memo in place of the bank's: a row the review left with no
 * memo (`null`) is sent with none, never with the bank's.
 */
function withReviewMemo(provider: ProviderTransaction, memo: string | null): ProviderTransaction {
  const { memo: _bankMemo, ...bankRow } = provider;
  return memo === null ? bankRow : { ...bankRow, memo };
}

/** The two calls this stage makes. */
export type CreateClient = Pick<YnabClient, 'createTransactions' | 'getTransactions'>;

/** What the batch create will send, and for which rows. */
export interface BuiltCreates {
  /** The regular rows the batch carries, in the order of their bodies. */
  regular: SyncSessionCandidate[];
  /** The transfer rows the batch carries, after the regular ones. */
  transfers: SyncSessionCandidate[];
  /** The bodies: every regular row's, then every transfer's. */
  payloads: YnabCreateTransaction[];
  /**
   * Which rows built each import id, so a `duplicate_import_ids` id YNAB hands back after the
   * call can be mapped straight to the row(s) that produced it — YNAB remembers import_ids
   * even for a DELETED transaction, so a create carrying one is silently dropped: nothing is
   * created, and the id comes back in that array. Value is an ARRAY, not a single rowId:
   * installment rows share one `identifier` (a known, deferred issue), so more than one row can
   * build the SAME import_id — every one of them must be marked skipped when YNAB reports it as a
   * duplicate, not just the last one built.
   */
  importIdToRowIds: Map<string, string[]>;
  /** The reverse, for the read-back: which import id did this row send? */
  rowImportId: Map<string, string>;
  /** A row held back or whose body could not be built, in row order (regular, then transfers). */
  errors: RowError[];
}

/** What YNAB answered, and what the read-back found. */
export interface CreatedRows {
  /** The ids YNAB answered were duplicates, as it answered them. */
  duplicateImportIds: string[];
  /** Every row that built one of those ids. The fold narrows both lists to the rows it skips. */
  duplicateRowIds: string[];
  /** The ids of the live transactions in this account per import id, from the read-back. */
  liveIds: Map<string, string[]>;
  /** Rows whose read-back failed: their outcome stays unknown. */
  unconfirmable: Set<string>;
  /** The batch's own error, then one per row the read-back could not confirm. */
  errors: RowError[];
}

/**
 * A row from an earlier batch create that got no answer (`createOutcomeUnknown`) may
 * already be in YNAB. One WITH an import id is safe to send again: YNAB recognises the id and
 * answers "duplicate", which the read-back and the fold read as "the earlier attempt created it"
 * when a live copy is there. One WITHOUT an import id (a charge still pending at the card company
 * has no bank identifier) would be created a second time, and nothing here can prove whether
 * YNAB has it: so it is held back, reported, and left approved. The next sync settles it, since
 * the matcher's own tiers (date and amount, one YNAB row per bank row) see what YNAB holds.
 */
const HELD_UNCONFIRMED =
  'The last import got no answer from YNAB, which may have saved this row anyway. The row has no import id, so YNAB cannot recognise a second copy: it was held back so it is not created twice. Sync this account again: the new sync offers the row only if YNAB does not have it.';

/**
 * The create bodies for the approved new rows. A row is approvable when it has a category, is a
 * transfer, or carries a COMPLETE split. Transfers create with payee_id and NO category (YNAB
 * auto-creates the mirror); regular rows create with payee_name + category, or — for a split row
 * — `category_id: null` + `subtransactions` (see `toYnabTransactions`). All creates land in ONE
 * createTransactions call.
 *
 * NB `stripUnassignableCategories` is deliberately NOT applied here — only to updates. A create
 * has no existing categorization to clobber.
 */
export function buildCreates(
  rows: { regular: SyncSessionCandidate[]; transfers: SyncSessionCandidate[] },
  session: Pick<SyncSession, 'ynabAccountId' | 'provider' | 'categories'>
): BuiltCreates {
  const errors: RowError[] = [];
  const importIdToRowIds = new Map<string, string[]>();
  const rowImportId = new Map<string, string>();
  const addImportIdRow = (importId: string | undefined, rowId: string) => {
    if (!importId) return;
    rowImportId.set(rowId, importId);
    const existing = importIdToRowIds.get(importId);
    if (existing) existing.push(rowId);
    else importIdToRowIds.set(importId, [rowId]);
  };
  const heldBack = (t: SyncSessionCandidate, importId: string | undefined): boolean => {
    if (!t.createOutcomeUnknown || importId) return false;
    errors.push({ rowId: t.rowId, error: HELD_UNCONFIRMED, code: 'IMPORT_ROW_HELD' });
    return true;
  };

  const regular: SyncSessionCandidate[] = [];
  const builtRegularTxs: YnabCreateTransaction[] = [];
  for (const t of rows.regular) {
    const categorized: CategorizedTransaction = {
      transaction: { ...withReviewMemo(t.provider, t.memo), description: t.payeeName },
      categoryId: t.categoryId,
      ...(t.splitLines?.length ? { splitLines: t.splitLines } : {}),
    };
    try {
      const built = toYnabTransactions([categorized], session.ynabAccountId, session.provider, {
        categories: session.categories,
      })[0];
      // One body per row in: a missing one is a bug in the builder, reported as this row's error.
      if (!built) throw new Error('toYnabTransactions built no body for the row');
      if (heldBack(t, built.import_id)) continue;
      builtRegularTxs.push(built);
      regular.push(t);
      addImportIdRow(built.import_id, t.rowId);
    } catch (error) {
      // Belt-and-suspenders (kept deliberately): the approval gate (`approvedForImport`) already
      // excludes anything `rowIsApprovable` would reject, so this should be unreachable in
      // practice — but a build-time invariant the gate doesn't itself enforce (e.g. a future
      // `toYnabTransactions` check) still gets its own per-row error instead of a 500.
      errors.push({
        rowId: t.rowId,
        error: describeError(error),
        code: 'IMPORT_ROW_UNBUILDABLE', // no `cause`: its message names the payee
      });
    }
  }

  const transferBodies: TransferTransaction[] = rows.transfers.map((t) => ({
    transaction: withReviewMemo(t.provider, t.memo),
    transferPayeeId: t.transferPayeeId!,
  }));
  const transfers: SyncSessionCandidate[] = [];
  const transferTxs: YnabCreateTransaction[] = [];
  const builtTransfers = toYnabTransferTransactions(
    transferBodies,
    session.ynabAccountId,
    session.provider
  );
  rows.transfers.forEach((t, i) => {
    const tx = builtTransfers[i];
    // The builder maps one body per row; a missing one is a bug, and the import fails loudly.
    if (!tx) throw new Error('toYnabTransferTransactions built fewer bodies than rows');
    if (heldBack(t, tx.import_id)) return;
    transfers.push(t);
    transferTxs.push(tx);
    addImportIdRow(tx.import_id, t.rowId);
  });

  return {
    regular,
    transfers,
    payloads: [...builtRegularTxs, ...transferTxs],
    importIdToRowIds,
    rowImportId,
    errors,
  };
}

/** Send the batch, when it carries anything, and read back what an unanswered attempt may have left. */
export async function createNewRows(
  client: CreateClient,
  session: Pick<SyncSession, 'id' | 'ynabAccountId' | 'budgetId'>,
  built: BuiltCreates,
  progress: ImportProgress
): Promise<CreatedRows> {
  const sent = await sendBatch(client, session, built, progress);
  const readBack = await readBackUnanswered(
    client,
    session.budgetId ?? getBudgetId(),
    session.ynabAccountId,
    [...built.regular, ...built.transfers],
    sent.duplicateRowIds
  );
  return {
    duplicateImportIds: sent.duplicateImportIds,
    duplicateRowIds: sent.duplicateRowIds,
    liveIds: readBack.liveIds,
    unconfirmable: readBack.unconfirmable,
    errors: [...sent.errors, ...readBack.errors],
  };
}

async function sendBatch(
  client: CreateClient,
  session: Pick<SyncSession, 'id' | 'ynabAccountId' | 'budgetId'>,
  built: BuiltCreates,
  progress: ImportProgress
): Promise<{ duplicateImportIds: string[]; duplicateRowIds: string[]; errors: RowError[] }> {
  let duplicateImportIds: string[] = [];
  let duplicateRowIds: string[] = [];
  const errors: RowError[] = [];
  if (built.regular.length > 0 || built.transfers.length > 0) {
    try {
      const result = await client.createTransactions(
        session.budgetId ?? getBudgetId(),
        built.payloads
      );
      // A created transfer comes back TWICE — YNAB also saves (and returns) its mirror in the
      // target account — so count only this session's account, or "1 row" reads "2 created"
      // (live, 2026-09-30). Without `transactions`, the ids are all we have.
      progress.createdIds = result.transactions
        ? result.transactions.filter((t) => t.account_id === session.ynabAccountId).map((t) => t.id)
        : [...result.transaction_ids];
      progress.created = progress.createdIds.length;
      duplicateImportIds = result.duplicate_import_ids;
      duplicateRowIds = duplicateImportIds.flatMap(
        (importId) => built.importIdToRowIds.get(importId) ?? []
      );
      // YNAB has now durably accepted these creates — a session-file save failure from here
      // on must be reported as "already in YNAB, do not retry", never as the generic 500 (see
      // `unsavedImportError` in ./progress.ts).
      progress.ynabWritten = true;
      logAccepted(session, 'create', progress.createdIds);
    } catch (error) {
      // Only a 4xx answer proves YNAB wrote nothing. After anything else (a timeout, a network
      // failure, a 5xx) it may have created every row of the batch, so each row is marked, and
      // the retry treats it as possibly in YNAB already (see `HELD_UNCONFIRMED`).
      const refused = isYnabRefusal(error);
      if (!refused) {
        progress.ynabMayHaveWritten = true;
        for (const t of [...built.regular, ...built.transfers]) t.createOutcomeUnknown = true;
      }
      errors.push({
        rowId: 'batch-create',
        rowIds: [...built.regular, ...built.transfers].map((t) => t.rowId),
        error: refused
          ? describeError(error)
          : `${describeError(error)}. YNAB may have saved these rows anyway: importing again does not create a second copy.`,
        code: refused ? 'IMPORT_CREATE_REFUSED' : 'IMPORT_CREATE_UNANSWERED',
        cause: error,
      });
    }
  }
  return { duplicateImportIds, duplicateRowIds, errors };
}

/**
 * A "duplicate" answer for a row an unanswered attempt carried is NOT proof that attempt
 * created it. YNAB also remembers the import id of a transaction deleted in YNAB, and
 * such a row can be un-ignored, approved and sent again. So the account is read back, here under
 * the session lock, and only a LIVE transaction in this account that carries the exact import id
 * confirms the row (one per row, should two rows share an id; the fold hands them out). With
 * none, it is the deleted case. If the read itself fails, the outcome stays unknown: the row
 * keeps its mark and approval and gets a per-row error.
 *
 * The read starts at the earliest such row's date, so a copy whose date was moved earlier in
 * YNAB is not found: the row is then taken for the deleted case, skipped and ignored, and
 * nothing is created twice.
 */
async function readBackUnanswered(
  client: CreateClient,
  budgetId: string,
  accountId: string,
  sentRows: SyncSessionCandidate[],
  duplicateRowIds: string[]
): Promise<{ liveIds: Map<string, string[]>; unconfirmable: Set<string>; errors: RowError[] }> {
  const duplicateSet = new Set(duplicateRowIds);
  const toConfirm = sentRows.filter(
    (t) => duplicateSet.has(t.rowId) && t.createOutcomeUnknown && !t.duplicateImportId
  );
  const liveIds = new Map<string, string[]>();
  const unconfirmable = new Set<string>();
  const errors: RowError[] = [];
  if (toConfirm.length > 0) {
    const sinceDate = toConfirm.map((t) => t.provider.date).sort()[0];
    try {
      const { transactions } = await client.getTransactions(budgetId, {
        accountId,
        ...(sinceDate === undefined ? {} : { sinceDate }),
      });
      for (const tx of transactions) {
        if (tx.deleted || tx.account_id !== accountId || !tx.import_id) continue;
        liveIds.set(tx.import_id, [...(liveIds.get(tx.import_id) ?? []), tx.id]);
      }
    } catch (error) {
      // silent-ok: there is always a row to report it on: the read is made only for them.
      for (const t of toConfirm) {
        unconfirmable.add(t.rowId);
        errors.push({
          rowId: t.rowId,
          error: `YNAB answered that it already has this row's import id, but reading the account back to check failed (${describeError(error)}), so the app could not confirm the row is in YNAB. It stays approved. Import again, or sync this account again.`,
          code: 'IMPORT_ROW_UNCONFIRMED',
          cause: error,
        });
      }
    }
  }
  return { liveIds, unconfirmable, errors };
}
