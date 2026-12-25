import path from 'path';
import {
  healLegacyPendingMemos,
  listSyncSessions,
  loadSyncSession,
  preserveReviewEdits,
  readSessionDirectory,
  removeSyncSessionFiles,
  sessionDirectorySignature,
  SessionSchemaError,
  writeSyncSession,
  type SessionDirectory,
  type SessionDirectorySignature,
} from '@sync/session-writer';
import { sanitizeSessionCategories } from '@sync/category-policy';
import {
  finishedAtMs,
  isPastRetention,
  parseRetentionDays,
  retentionCandidates,
  SESSION_RETENTION_ENV,
} from '@sync/session-retention';
import { logEvent } from '@sync/log-file';
import { PRODUCT_NAME } from '@sync/product';
import { belongsToAccount, onlyRowsMissingElsewhere } from '@sync/waiting-session';
import { decisionsForSession } from '@sync/sync-decisions';
import { providerKey, toMilliunits } from '@sync/matcher';
import { isSessionDone, type SyncSession, type RowUpdate, type StoreNotice } from '@sync/types';
import { getProjectRoot } from './project-root';
import { ApiError } from './api-errors';
import { applyRowPatch } from './row-patch';
import { captureWithNotices } from './store-notices';
import { captureDecisions } from './sync-decisions-store';
import { sharedWriteLock } from './write-lock';

const VALID_SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/**
 * Validate that a session ID contains only safe characters.
 * Prevents path traversal attacks (e.g., "../../etc/passwd").
 *
 * Throws a typed `ApiError(400, ...)` — deliberately WITHOUT the offending id in the message
 *: a traversal attempt like `../etc` would otherwise be echoed straight back into an
 * HTTP response body, and every route's catch-all used to do exactly that via a bare
 * `error.message`.
 */
function validateSessionId(id: string): void {
  if (!VALID_SESSION_ID.test(id)) {
    throw new ApiError(400, 'Invalid session id');
  }
}

/**
 * Per-session lock, keyed by session id, `globalThis`-backed for the same reason as the job
 * registry in `sync-jobs.ts`: `next dev` compiles each route into its own module graph, so a
 * module-level Map would be one lock PER ROUTE — the import route and a row PATCH would never
 * contend, which is the exact race `mutateSession` exists to close.
 */
const LOCKS_KEY = '__ynabSyncSessionLocks';
type LockMap = Map<string, Promise<void>>;

function sessionLocks(): LockMap {
  const g = globalThis as typeof globalThis & { [LOCKS_KEY]?: LockMap };
  g[LOCKS_KEY] ??= new Map();
  return g[LOCKS_KEY];
}

async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const locks = sessionLocks();
  const existing = locks.get(sessionId) ?? Promise.resolve();

  let release!: () => void;
  const lock = new Promise<void>((r) => {
    release = r;
  });
  locks.set(sessionId, lock);

  await existing;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(sessionId) === lock) {
      locks.delete(sessionId);
    }
  }
}

/**
 * Get the sessions directory path: `<project-root>/data/sessions/`.
 */
function getSessionsDir(): string {
  return path.join(getProjectRoot(), 'data', 'sessions');
}

/**
 * List all sync sessions (summaries only).
 */
export async function listSessions() {
  return listSyncSessions(getSessionsDir());
}

/**
 * The same summaries, with the names of the files that could not be read as a session: for a
 * caller that acts on "no session waits", which a list alone cannot prove.
 */
export async function readSessions() {
  const { entries, skipped } = await readSessionDirectory(getSessionsDir());
  return { sessions: entries.map((entry) => entry.summary), skipped };
}

/**
 * Read a session from disk, healing anything the category policy forbids.
 *
 * A session written before the sign-aware fix can carry the income-only `Inflow: Ready to Assign`
 * pre-filled on expense rows; those self-heal here rather than needing a re-sync. This is the
 * ONE read path — `updateTransaction` goes through it too, so a single-row PATCH can't re-write
 * the un-healed rows straight back to disk. `sanitizeSessionCategories` only ever touches a row's
 * `categoryId`/`categoryName`/`categorySuggestion` when `categoryId` is a disallowed NON-NULL
 * value — a split row's legitimately-`null` `categoryId` (balanced across `splitLines` instead)
 * is never "disallowed" and is left completely untouched, `splitLines` included. Pending rows
 * written before `bankMemo` existed get today's memo default (`healLegacyPendingMemos`), so an
 * empty legacy memo can never wipe a YNAB memo on import.
 */
async function readSession(id: string): Promise<SyncSession> {
  let session: SyncSession;
  try {
    session = await loadSyncSession(id, getSessionsDir());
  } catch (error) {
    // A file this build must not use is never healed, changed or written back (DECISIONS #125):
    // refused here with a fixed text, before any caller can touch it.
    if (error instanceof SessionSchemaError) throw new ApiError(409, SCHEMA_REFUSALS[error.kind]);
    throw error;
  }
  sanitizeSessionCategories(session);
  healLegacyPendingMemos(session);
  return session;
}

/** What the client is told about a session file this build will not open. */
export const SCHEMA_REFUSALS: Record<SessionSchemaError['kind'], string> = {
  newer: `This session was written by a newer version of ${PRODUCT_NAME}. Update the app to open it; the file was left as it is.`,
  invalid:
    'This session file has a schema version this app does not know, so it was not opened. The file was left as it is.',
};

/**
 * Load a full sync session by ID. Healed on read — see {@link readSession}. In-memory only; the
 * next save persists it.
 */
export async function loadSession(id: string) {
  validateSessionId(id);
  return readSession(id);
}

export interface MutateContext {
  /**
   * Tell `mutateSession` NOT to write the session back — for a callback that decided to change
   * nothing (an already-done session, a validation failure). Without it every no-op mutation
   * would still rewrite the file.
   */
  skipWrite(): void;
}

/**
 * Read → mutate → write a session as ONE critical section under its per-session lock.
 *
 * This is the ONLY way an EXISTING session is mutated by the web app — any web route. (The
 * sync worker, `scripts/sync-cli.ts`, writes brand-new session files directly via
 * `writeSyncSession` — correctly so, since it never mutates one that already exists.) A lock
 * that wraps only the write is not a lock: before this existed the import route did an unlocked
 * `loadSession`, spent seconds in YNAB round-trips, then saved — and any row PATCH that landed
 * in between was overwritten by the stale snapshot (and stamped `imported`). The lock is held
 * for the WHOLE callback, network calls included; the review dialog is modal during an import,
 * so a concurrent edit is a second tab and should simply queue.
 *
 * The callback mutates `session` in place and its return value is passed through. Throwing
 * skips the write (the file keeps its previous, still-atomic contents).
 *
 * A retry's session (`retryOf`) first takes over the partly synced one it completes
 * ({@link closeSuperseded}): nothing may be decided in it before the edits of that one are in it,
 * or they would overwrite the decision.
 *
 * `fn` may be sync OR async (`T | Promise<T>`) — several callers (a plain status flip, a bulk
 * predicate loop) touch nothing async and would otherwise trip `require-await`.
 */
export async function mutateSession<T>(
  id: string,
  fn: (session: SyncSession, ctx: MutateContext) => T | Promise<T>
): Promise<T> {
  for (;;) {
    const outcome = await mutateStored(id, fn, { unlessRetry: true });
    if ('result' in outcome) return outcome.result;
    await takeOverRetried(outcome.retry);
  }
}

/** {@link mutateSession}'s critical section; with `unlessRetry`, hands a retry's session back. */
async function mutateStored<T>(
  id: string,
  fn: (session: SyncSession, ctx: MutateContext) => T | Promise<T>,
  opts: { unlessRetry?: boolean } = {}
): Promise<{ result: T } | { retry: SyncSession }> {
  validateSessionId(id);
  return withSessionLock(id, async () => {
    const session = await readSession(id);
    if (opts.unlessRetry && session.retryOf !== undefined) return { retry: session };
    let write = true;
    const result = await fn(session, {
      skipWrite: () => {
        write = false;
      },
    });
    if (write) await writeSyncSession(session, getSessionsDir());
    return { result };
  });
}

/** Close the session `newer` retried, handing its edits over. A deleted one has none to hand. */
async function takeOverRetried(newer: SyncSession): Promise<void> {
  if (newer.retryOf === undefined) return;
  try {
    await closeSuperseded(newer.retryOf, newer, Date.now());
  } catch (error) {
    // Gone: retention or a person removed the file, and the retry read its edits before that.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mutateStored(newer.id, (latest) => {
      delete latest.retryOf;
    });
  }
}

/**
 * Update a single transaction (new or pending) within a session, under the session lock, and
 * return the updated session.
 *
 * ALL the checking happens inside the lock, in `applyRowPatch` (`./row-patch.ts`), against the
 * session this critical section just read: a finished session or an already-imported row is a
 * 409, an unknown row a 404 (naming neither the rowId nor the sessionId), and the
 * category policy / picker set / split rules are 400s. It then runs `composeRowUpdate`, the
 * AUTHORITATIVE chokepoint for healing a stale `"Transfer : X"` label and demoting an
 * approved row the patch made un-importable — every API caller, a direct `curl` included,
 * reaches it here, before anything touches disk. Throwing skips the write.
 */
export async function updateTransaction(
  sessionId: string,
  rowId: string,
  updates: RowUpdate,
  undoIfUnchanged?: unknown
): Promise<SyncSession> {
  return mutateSession(sessionId, (session) => {
    applyRowPatch(session, rowId, updates, undoIfUnchanged);
    return session;
  });
}

/** The removals a snapshot of the directory allows at `now`, and what the plan line says. */
function planRemovals(
  snapshot: SessionDirectory,
  now: number,
  days: number
): { ids: string[]; strays: number; finishedDays: string[] } {
  const entries = snapshot.entries.map((e) => ({
    ...e.summary,
    fileId: e.fileId,
    ...(e.superseded ? { superseded: true } : {}),
    ...(e.hasImportedRows ? { hasImportedRows: true } : {}),
    entry: e,
  }));
  const { candidates, strays } = retentionCandidates(entries);
  const due = candidates.filter((c) =>
    isPastRetention(finishedAtMs(c.entry, c.entry.mtimeMs), now, days)
  );
  return {
    ids: due.map((c) => c.fileId),
    strays,
    finishedDays: due
      .map((c) => new Date(finishedAtMs(c.entry, c.entry.mtimeMs)).toISOString().slice(0, 10))
      .sort(),
  };
}

function sameSignature(a: SessionDirectorySignature, b: SessionDirectorySignature): boolean {
  if (a.size !== b.size) return false;
  for (const [name, stamp] of a) if (b.get(name) !== stamp) return false;
  return true;
}

/**
 * Remove the finished session files the retention rule allows (DECISIONS #125;
 * `src/sync/session-retention.ts` has the rule). Returns the ids removed.
 *
 * - OPT-IN. The window comes from `YNAB_SYNC_SESSION_RETENTION_DAYS` at call time: unset or `0`
 *   removes nothing, and a value that is not a whole number of days removes NOTHING, with a
 *   warning.
 * - One read of the directory proposes the removals, judging each file by its NAME (a file whose
 *   id differs from its name is passed over, and counted once in a warning). Before anything is
 *   removed, one line says how many and between which finish dates.
 * - Each one is then decided AGAIN under its own session lock, against the directory as it is at
 *   that moment (every rule: the account's newest, its three newest finished, the account id,
 *   the window), and removed inside that same critical section: a lock must also hold the read.
 *   The directory is re-read in full only when its signature (each file's inode, size and time)
 *   changed. So a removal cannot race `mutateSession`: an edit queued behind it finds no file
 *   (ENOENT, a 404) and never writes one back, and a session an edit changed meanwhile is judged
 *   by what the edit left.
 * - A file that cannot be read, or that a newer version wrote, is never removed.
 * - One run at a time in the whole process. The log says how many were removed, never which: a
 *   session id ends in a card's last digits.
 *
 * Only `scheduleSessionPrune` calls it in production, from the boot hook and after an import or
 * a close. A GET route never does: a GET must never change anything
 * (`session-prune-callers.test.ts` holds that).
 */
export async function pruneFinishedSessions(now: number = Date.now()): Promise<string[]> {
  return sharedWriteLock('session-prune')(async () => {
    const setting = parseRetentionDays(process.env[SESSION_RETENTION_ENV]);
    if (setting.warning) {
      logEvent('config.value_ignored', {
        msg: `[sessions] ${setting.warning}`,
        code: 'CONFIG_VALUE_IGNORED',
        attrs: { name: SESSION_RETENTION_ENV },
      });
    }
    const days = setting.days;
    if (days === null) return [];

    const dir = getSessionsDir();
    let snapshot = await readSessionDirectory(dir);
    const plan = planRemovals(snapshot, now, days);
    if (plan.strays > 0) {
      logEvent('session.retention_passed_over', {
        msg:
          `[sessions] retention passes over ${plan.strays} session file(s) whose name does not ` +
          'match the id inside them; they are left as they are',
        code: 'SESSION_NAME_MISMATCH',
        attrs: { count: plan.strays },
      });
    }
    if (plan.ids.length === 0) return [];
    logEvent('session.retention_started', {
      msg:
        `[sessions] retention is on (${SESSION_RETENTION_ENV}=${days}): removing ${plan.ids.length} ` +
        `finished session(s) that finished between ${plan.finishedDays[0]} and ` +
        `${plan.finishedDays[plan.finishedDays.length - 1]}`,
      attrs: { count: plan.ids.length, days },
    });

    const removed: string[] = [];
    for (const id of plan.ids) {
      if (!VALID_SESSION_ID.test(id)) continue; // a file name, but never joined to a path unchecked
      try {
        const gone = await withSessionLock(id, async () => {
          // The lock holds the read: the directory as it is NOW decides.
          if (!sameSignature(await sessionDirectorySignature(dir), snapshot.signature)) {
            snapshot = await readSessionDirectory(dir);
          }
          if (!planRemovals(snapshot, now, days).ids.includes(id)) return false;
          await removeSyncSessionFiles(id, dir);
          // Keep the snapshot true without a full re-read: only this file left it.
          snapshot.entries = snapshot.entries.filter((e) => e.fileId !== id);
          snapshot.signature.delete(`${id}.json`);
          return true;
        });
        if (gone) removed.push(id);
      } catch (error) {
        logEvent('session.retention_failed', {
          msg: '[sessions] could not remove a finished session',
          error,
          code: 'SESSION_RETENTION_FAILED',
        });
      }
    }
    if (removed.length > 0) {
      logEvent('session.retention_completed', {
        msg: `[sessions] removed ${removed.length} finished session(s)`,
        attrs: { count: removed.length },
      });
    }
    return removed;
  });
}

/** One prune at a time, and at most one more queued behind it, process-wide. */
interface PruneSchedule {
  running: Promise<void> | null;
  again: boolean;
  /** How many prune runs the scheduler has started (tests). */
  runs: number;
}
const PRUNE_KEY = '__ynabSyncSessionPrune';
function pruneSchedule(): PruneSchedule {
  const g = globalThis as typeof globalThis & { [PRUNE_KEY]?: PruneSchedule };
  g[PRUNE_KEY] ??= { running: null, again: false, runs: 0 };
  return g[PRUNE_KEY];
}

/**
 * Start a prune in the background and return at once: the boot hook and the import and close
 * routes call this, so neither the server's start nor a response waits for it, and a failure is
 * logged, never thrown. Calls that arrive while one runs fold into ONE more run after it (an
 * import across several sessions finishes them one by one).
 */
export function scheduleSessionPrune(reason: 'boot' | 'import' | 'close'): void {
  try {
    const schedule = pruneSchedule();
    if (schedule.running) {
      schedule.again = true;
      return;
    }
    schedule.running = (async () => {
      try {
        do {
          schedule.again = false;
          schedule.runs++;
          try {
            await pruneFinishedSessions();
          } catch (error) {
            logEvent('session.retention_failed', {
              msg: `[sessions] removing old finished sessions failed (after ${reason})`,
              error,
              code: 'SESSION_RETENTION_FAILED',
            });
          }
        } while (schedule.again);
      } finally {
        schedule.running = null;
      }
    })();
  } catch {
    // silent-ok: the run logs its own failures; one here must not reach the caller.
  }
}

/** Resolves when no scheduled prune is running (tests and the scenario suite). */
export function whenSessionPruneSettled(): Promise<void> {
  return pruneSchedule().running ?? Promise.resolve();
}

/** Tests only: how many prune runs the scheduler has started in this process. */
export function __sessionPruneRunsForTests(): number {
  return pruneSchedule().runs;
}

/**
 * Close any older open sessions of the same account when a new session is written.
 * Runs in the server through `mutateSession` so each close holds the per-session lock
 * and never races an in-flight import or row PATCH.
 *
 * A superseded session was never reviewed, so its skipped rows must NOT become ignores:
 * `superseded: true` tells `POST /api/sessions/[id]/close` to skip `captureIgnores` while
 * still allowing `captureDecisions` retry for any `partially_imported` rows.
 *
 * The session a retry completes (`newer.retryOf`) hands its latest edits over as it closes.
 *
 * Never throws: directory/newer-session read failures and per-session errors each log
 * `session.superseded_close_failed` and continue so remaining sessions still close.
 */
export async function closeSupersededSessionsFor(
  newerId: string,
  nowMs: number = Date.now()
): Promise<string[]> {
  const dir = getSessionsDir();
  let newer: SyncSession;
  let entries: SessionDirectory['entries'];
  try {
    newer = await loadSession(newerId);
    ({ entries } = await readSessionDirectory(dir));
  } catch (error) {
    logEvent('session.superseded_close_failed', {
      msg: `[sessions] failed to close superseded sessions for ${newerId}`,
      sessionId: newerId,
      error,
      code: 'SESSION_NOT_SAVED',
    });
    return [];
  }

  const account = { id: newer.ynabAccountId, name: newer.ynabAccountName };
  const closedIds: string[] = [];

  for (const entry of entries) {
    if (entry.fileId === newer.id) continue;
    if (!belongsToAccount(entry.summary, account)) continue;
    // A finished one still hands over what it imported while the retry ran.
    if (isSessionDone(entry.summary.status) && entry.fileId !== newer.retryOf) continue;
    if (entry.summary.createdAt.localeCompare(newer.createdAt) > 0) continue;

    try {
      const didClose = await closeSuperseded(entry.fileId, newer, nowMs);
      if (didClose) closedIds.push(entry.fileId);
    } catch (error) {
      logEvent('session.superseded_close_failed', {
        msg: `[sessions] failed to close superseded session ${entry.fileId}`,
        sessionId: entry.fileId,
        accountId: newer.ynabAccountId,
        error,
        code: 'SESSION_NOT_SAVED',
      });
    }
  }
  return closedIds;
}

/**
 * Close one session that `newer` supersedes; false when it was finished already, or when `newer` is
 * partly synced and this one keeps its rows of the missing dates (`onlyRowsMissingElsewhere`,
 * DECISIONS #1088).
 *
 * When `newer` is its retry, its edits go over first: the worker read them earlier, and they may
 * have changed since. Both locks are held, always the older session's first, so two of these never
 * wait for each other. Until `retryOf` is gone nothing else can have changed `newer`
 * ({@link mutateSession}), so the copy overwrites no decision made there.
 */
async function closeSuperseded(oldId: string, newer: SyncSession, nowMs: number): Promise<boolean> {
  return mutateSession(oldId, async (old, ctx) => {
    if (newer.retryOf === old.id) {
      await mutateStored(newer.id, (latest, latestCtx) => {
        if (latest.retryOf !== old.id) {
          latestCtx.skipWrite();
          return;
        }
        Object.assign(latest, preserveReviewEdits(old, latest));
        delete latest.retryOf;
      });
    }
    const missing = newer.retryOf === old.id ? undefined : newer.partialSync?.missingWindows;
    if (isSessionDone(old.status)) {
      ctx.skipWrite();
      return false;
    }
    const kept = missing && onlyRowsMissingElsewhere(old, missing);
    if (kept) {
      Object.assign(old, kept);
      return false;
    }
    if (old.status === 'partially_imported' && old.ledgerCaptured !== true) {
      const drafts = decisionsForSession(old, providerKey, toMilliunits);
      if (drafts.length > 0) {
        const notices: StoreNotice[] = [];
        const captured = await captureWithNotices(
          'ledger',
          notices,
          {
            msg: '[sessions] capturing decisions for superseded session failed (non-fatal)',
            sessionId: old.id,
          },
          (onKept) => captureDecisions(drafts, nowMs, onKept)
        );
        old.ledgerCaptured = captured !== undefined;
      }
    }
    old.status = 'closed';
    old.finishedAt = new Date(nowMs).toISOString();
    old.superseded = true;
    return true;
  });
}
