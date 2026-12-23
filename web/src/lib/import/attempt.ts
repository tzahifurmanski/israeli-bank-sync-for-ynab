/**
 * What one import leaves behind to explain it later (DECISIONS #174): an `ImportAttempt` on the
 * session file, and the `import.*` records of the log. The file keeps the text of each row's error,
 * as the person was shown it; the log keeps only its code, because that text can name a payee or a
 * category.
 */
import { logEvent } from '@sync/log-file';
import { currentTrace } from '@sync/trace-context';
import type { ImportAttempt, SyncSession } from '@sync/types';
import type { ImportOutcome } from './fold-results';
import type { ImportProgress } from './progress';
import type { RowError } from './select-rows';

/** This import as the session file keeps it. */
export function importAttempt(progress: ImportProgress, errors: RowError[]): ImportAttempt {
  const traceId = currentTrace()?.traceId;
  return {
    at: progress.startedAt,
    ...(traceId === undefined ? {} : { traceId }),
    created: [...progress.createdIds],
    updated: [...progress.updatedIds],
    errors: errors.map(({ rowId, rowIds, code, error }) => ({
      rowId,
      ...(rowIds === undefined ? {} : { rowIds }),
      code,
      error,
    })),
  };
}

type LoggedSession = Pick<SyncSession, 'id' | 'ynabAccountId'>;

const idsOf = (session: LoggedSession) => ({
  sessionId: session.id,
  accountId: session.ynabAccountId,
});

/** Just before the first write. With no `import.completed` after it, the import did not finish. */
export function logImportStarted(
  session: LoggedSession,
  { creates, updates }: { creates: number; updates: number }
): void {
  logEvent('import.started', {
    msg: `[import] session ${session.id}: sending ${creates} new row(s) and ${updates} update(s) to YNAB`,
    attrs: { creates, updates },
    ...idsOf(session),
  });
}

/**
 * YNAB accepted these ids just now, or was found to hold them from an earlier, unanswered attempt
 * (`confirmed`): the only record of them if the session cannot be saved.
 */
export function logAccepted(
  session: LoggedSession,
  change: 'create' | 'update' | 'confirmed',
  ids: readonly string[]
): void {
  if (ids.length === 0) return;
  logEvent('import.accepted', {
    msg: `[import] session ${session.id}: YNAB has ${ids.length} row(s) of it (${change})`,
    attrs: { change, ids },
    ...idsOf(session),
  });
}

const rowIdsOf = (failures: RowError[]): string[] =>
  failures.flatMap(({ rowId, rowIds }) => rowIds ?? [rowId]);

/**
 * Before the session file is written, because a save that fails takes the rows' errors with it: the
 * ids the read-back confirmed, then one record for each reason rows failed.
 */
export function logImportOutcome({ session, failures, confirmedIds }: ImportOutcome): void {
  logAccepted(session, 'confirmed', confirmedIds);
  const byReason = new Map<string, RowError[]>();
  for (const failure of failures) {
    const { code, cause } = failure;
    const reason = `${code} ${cause instanceof Error ? cause.message : ''}`;
    byReason.set(reason, [...(byReason.get(reason) ?? []), failure]);
  }
  for (const alike of byReason.values()) {
    const [first] = alike;
    if (first === undefined) continue;
    const rowIds = rowIdsOf(alike);
    logEvent('import.rows_failed', {
      msg: `[import] session ${session.id}: ${rowIds.length} row(s) were not imported`,
      attrs: { rows: rowIds.length, rowIds: rowIds.join(' ') },
      ...idsOf(session),
      ...(first.cause === undefined
        ? { code: first.code }
        : { code: first.code, error: first.cause }),
    });
  }
}

/** After the session file is written. */
export function logImportCompleted({ session, body, failures }: ImportOutcome): void {
  logEvent('import.completed', {
    msg: `[import] session ${session.id}: ${session.status}`,
    attrs: {
      status: session.status,
      created: body.created,
      updated: body.updated,
      duplicates: body.duplicateRowIds.length,
      failed: rowIdsOf(failures).length,
    },
    ...idsOf(session),
  });
}
