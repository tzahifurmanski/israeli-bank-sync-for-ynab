/**
 * File I/O for the reconciliation check results (`data/reconcile/checks/<ynabAccountId>.json`).
 *
 * Split out of `reconcile-check.ts` on purpose: that module reaches client bundles, so it must
 * stay free of `node:` builtins. The sync worker writes through here; the app's route reads.
 * A result is a disposable snapshot, so a missing or unreadable file is "not checked", never an
 * error; a file that is there and cannot be used is logged (DECISIONS #174).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { addDaysYmd, israelYmd } from './calendar.js';
import { logEvent } from './log-file.js';
import {
  isOutdatedCheck,
  isReconcileRecord,
  upgradeReconcileCheck,
  type ReconcileCheck,
  type ReconcileRecord,
} from './reconcile-check.js';
import { syncLookbackStart } from './sync-windows.js';
import { writeJsonAtomic } from './write-json-atomic.js';

/** Where the results live, relative to the project root. */
export const CHECKS_DIR = ['data', 'reconcile', 'checks'] as const;

/** Where the reconcile records live, relative to the project root (DECISIONS #157). */
export const RECONCILED_DIR = ['data', 'reconcile', 'reconciled'] as const;

/** Days before the newest reconciliation the window starts, so the rows around it are seen. */
const WINDOW_BACK_DAYS = 7;
/** The window never starts later than this many days before today. */
const WINDOW_MIN_DAYS = 30;

/** A YNAB account id is a UUID; anything that could leave the directory is refused. */
const SAFE_ID = /^[\w-]+$/;

/** True for an id safe to use as a file name (the module's own rule). */
export function isSafeAccountId(id: string): boolean {
  return SAFE_ID.test(id);
}

function accountFile(dir: string, ynabAccountId: string, what: string): string {
  if (!SAFE_ID.test(ynabAccountId)) throw new Error(`invalid account id for ${what}`);
  return path.join(dir, `${ynabAccountId}.json`);
}

const checkFile = (dir: string, id: string): string => accountFile(dir, id, 'a check file');
const recordFile = (dir: string, id: string): string => accountFile(dir, id, 'a reconcile record');

/**
 * What `understand` makes of an account's file, or null: silently for one that is not there, with a
 * record for one that cannot be used. The record says what is wrong, never what the file holds.
 */
async function readAccountFile<T>(
  file: 'check' | 'record',
  filePath: string,
  accountId: string,
  understand: (parsed: unknown) => T | null
): Promise<T | null> {
  const unusable = (problem: 'unreadable' | 'notJson' | 'otherShape', error?: unknown): null => {
    logEvent('reconcile.file_unusable', {
      msg: `[reconcile] the stored ${file} cannot be used`,
      code: 'RECONCILE_FILE_UNUSABLE',
      ...(error === undefined ? {} : { error }),
      attrs: { file, problem },
      accountId,
    });
    return null;
  };
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return unusable('unreadable', error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unusable('notJson'); // the parser's error quotes the file
  }
  const understood = understand(parsed);
  if (understood !== null) return understood;
  if (file === 'check' && isOutdatedCheck(parsed)) return null; // DECISIONS #163
  return unusable('otherShape');
}

/** Replaces the account's stored check (atomically). */
export async function writeReconcileCheck(check: ReconcileCheck, checksDir: string): Promise<void> {
  await writeJsonAtomic(checkFile(checksDir, check.ynabAccountId), check);
}

/**
 * The account's stored check; null when there is none or it is not one this version can read: a
 * version 1 bank or Max check is read with the empty bill fields, any other version 1 file is none.
 */
export async function readReconcileCheck(
  checksDir: string,
  ynabAccountId: string
): Promise<ReconcileCheck | null> {
  if (!SAFE_ID.test(ynabAccountId)) return null;
  return readAccountFile(
    'check',
    checkFile(checksDir, ynabAccountId),
    ynabAccountId,
    upgradeReconcileCheck
  );
}

/** Replaces the account's reconcile record (atomically). */
export async function writeReconcileRecord(record: ReconcileRecord, dir: string): Promise<void> {
  await writeJsonAtomic(recordFile(dir, record.ynabAccountId), record);
}

/** The account's reconcile record; null when there is none, it is not one this version wrote, or it names another account. */
export async function readReconcileRecord(
  dir: string,
  ynabAccountId: string
): Promise<ReconcileRecord | null> {
  if (!SAFE_ID.test(ynabAccountId)) return null;
  return readAccountFile('record', recordFile(dir, ynabAccountId), ynabAccountId, (parsed) =>
    // A file that names another account (copied or renamed by hand) is not this account's record.
    isReconcileRecord(parsed) && parsed.ynabAccountId === ynabAccountId ? parsed : null
  );
}

/**
 * The first day a check fetches. It starts a week before the latest known reconciliation (the
 * account's `last_reconciled_at`, read as an Israel date, or its newest `reconciled` row, whichever
 * is later), so the rows YNAB has locked are not re-judged. It is never later than today − 30
 * days (a short account history still gets a month) and never earlier than the job's own start.
 * With neither date it is the job's start.
 */
export function checkWindowStart(input: {
  jobStart: string;
  today: string;
  lastReconciledAt: string | null;
  newestReconciledDate: string | null;
}): string {
  const dates: string[] = [];
  if (input.lastReconciledAt !== null) {
    const at = Date.parse(input.lastReconciledAt);
    if (!Number.isNaN(at)) dates.push(israelYmd(at));
  }
  if (input.newestReconciledDate !== null) dates.push(input.newestReconciledDate);
  if (dates.length === 0) return input.jobStart;
  const latest = dates.reduce((a, b) => (a > b ? a : b));
  const wanted = addDaysYmd(latest, -WINDOW_BACK_DAYS);
  const ceiling = addDaysYmd(input.today, -WINDOW_MIN_DAYS);
  const start = wanted > ceiling ? ceiling : wanted;
  return start < input.jobStart ? input.jobStart : start;
}

/**
 * Clamps a check's start so the login fetches exactly ONE window: no earlier than
 * `syncLookbackStart(maxMonths)`, the start of the single newest window the provider's
 * per-request cap allows (`splitDateRange` then returns one window ending today). The clamp
 * wins over every other rule here, including the today − 30 ceiling, which a cap under a month
 * would otherwise break; no provider's cap is that short. It only moves a start later, so the
 * YNAB rows read before the sign-in still cover the window.
 */
export function clampToOneWindow(start: string, maxMonths: number, now: number): string {
  const earliest = syncLookbackStart(maxMonths, now);
  return start < earliest ? earliest : start;
}

/**
 * The first day a bill-basis card's check fetches: the first of the previous month, so the bill
 * just charged and the one coming are both in the window whatever the last reconcile was
 * (decision 0163). `today` is an Israel `YYYY-MM-DD`.
 */
export function billCheckStart(today: string): string {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const previous = month === 1 ? { y: year - 1, m: 12 } : { y: year, m: month - 1 };
  return `${String(previous.y).padStart(4, '0')}-${String(previous.m).padStart(2, '0')}-01`;
}
