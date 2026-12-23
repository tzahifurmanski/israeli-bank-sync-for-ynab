/**
 * What YNAB has accepted so far in one import (DECISIONS #135), and the answer when the
 * session file then cannot be saved.
 *
 * The route creates one `ImportProgress` before it takes the session lock. The two stages that
 * call YNAB write into it the moment YNAB accepts something, and the fold adds the rows the
 * read-back confirmed. It lives outside the lock's callback on purpose: when the durable
 * session-file write fails, `mutateSession` rejects instead of resolving, so nothing the callback
 * returns reaches the route's catch, and only a value written along the way survives. One
 * record, not a separate counts snapshot, so there is exactly one place that can desync from the
 * answer's `created` and `updated`.
 */
import { ApiError } from '@/lib/api-errors';
import { logEvent } from '@sync/log-file';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';

export interface ImportProgress {
  /** ISO 8601. */
  startedAt: string;
  /** YNAB's ids behind `created`, and of every update it accepted (`ImportAttempt`). */
  createdIds: string[];
  updatedIds: string[];
  /** YNAB has already accepted at least one create or update for this import. */
  ynabWritten: boolean;
  /**
   * The batch create failed without a definite answer (see `isYnabRefusal`), so YNAB
   * may hold rows the session file is about to describe as not imported. A lost save would also
   * lose the rows' unconfirmed marks, and a retry would then re-send them.
   */
  ynabMayHaveWritten: boolean;
  /** Rows of this session's account now in YNAB because of this import. */
  created: number;
  /** Pending rows YNAB updated, each one fully (a split conversion only once read back). */
  updated: number;
}

/** A fresh record for one import: nothing written yet. */
export function startImportProgress(): ImportProgress {
  return {
    startedAt: new Date().toISOString(),
    createdIds: [],
    updatedIds: [],
    ynabWritten: false,
    ynabMayHaveWritten: false,
    created: 0,
    updated: 0,
  };
}

/** Whether YNAB has, or may have, writes from this import. */
export function ynabMayHoldWrites(progress: ImportProgress): boolean {
  return progress.ynabWritten || progress.ynabMayHaveWritten;
}

/**
 * The 500 for a session save that failed after YNAB accepted, or may have accepted, writes.
 *
 * The generic 500 would be actively misleading here — it reads as "nothing happened, safe
 * to retry", but a retry would re-create rows (or collide on duplicate import ids, silently
 * skipping the row rather than fixing anything). So the answer reports the real state instead:
 * `ynabWritten: true` + the counts as of the last successful call, and a message that says
 * outright not to re-import. The raw `error` (e.g. a disk path) is logged server-side only,
 * never put in the response — the same "no raw error message" rule as the route's catch-all.
 *
 * After a create that got no answer, YNAB may have the rows too, and the marks that
 * would have made a retry safe were in the save that failed. The body then always carries
 * `ynabMayHaveWritten`, beside `ynabWritten` when an update (or a later create) did land, so the
 * import dialog can refuse to offer Import again whichever happened.
 */
export function unsavedImportError(id: string, progress: ImportProgress, error: unknown): ApiError {
  logEvent('import.not_saved', {
    msg: `[import] session ${id}: YNAB has, or may have, writes from this import but the session could not be saved`,
    code: 'IMPORT_NOT_SAVED',
    error,
    sessionId: id,
    attrs: {
      created: progress.created,
      updated: progress.updated,
      unanswered: progress.ynabMayHaveWritten,
    },
  });
  return new ApiError(
    500,
    progress.ynabMayHaveWritten
      ? `YNAB gave no answer to the create, so it may have saved those rows (created ${progress.created}, updated ${progress.updated} confirmed), and the session could not be saved — do NOT re-import. Sync this account again to see what YNAB has, and check the log (${LOG_FILE_RELATIVE_PATH}).`
      : `Imported to YNAB (created ${progress.created}, updated ${progress.updated}) but the session could not be saved — do NOT re-import. Check data/sessions/${id}.json and the log (${LOG_FILE_RELATIVE_PATH}).`,
    {
      ...(progress.ynabWritten ? { ynabWritten: true } : {}),
      ...(progress.ynabMayHaveWritten ? { ynabMayHaveWritten: true } : {}),
      created: progress.created,
      updated: progress.updated,
    },
    { cause: error }
  );
}
