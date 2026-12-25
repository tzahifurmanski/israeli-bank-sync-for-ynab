/**
 * Reading and updating a single-document store: the decisions ledger
 * (`data/sync-decisions.json`) and the learned payee aliases (`config/payee-aliases.json`).
 *
 * Both are one JSON document, read whole and rewritten whole, gitignored, and not rebuildable
 * from YNAB: the ledger's ignores and the learned aliases exist nowhere else. So this module
 * offers exactly two things, and no way to write a store that has not just been loaded here:
 *
 * - `lookAtStoreFile` for a reader (the sync worker). It never throws and never touches the
 *   file. A file it cannot use costs that one run the store, with a message.
 * - `updateStoreFile` for a writer. It loads, hands the store to the caller's `update`, and
 *   writes the result. A write never destroys what was on disk:
 *     1. A file that is there and cannot be READ stops the update. It may be perfectly good and
 *        the failure may pass, so it is neither replaced nor moved.
 *     2. A file that is not a usable store is MOVED to `backups/<name>.set-aside-<time>.json`
 *        before the new document is written.
 *     3. A usable file that holds something the store would drop (a malformed entry, a key
 *        the store does not know) is COPIED to `backups/<name>.before-drop-<time>.json` first.
 *     4. Before the FIRST write of a day the file as it stands is copied to
 *        `backups/<name>.<YYYY-MM-DD>.json`, and the newest `DAILY_SNAPSHOTS_KEPT` are kept.
 *        One a day, not one a write: a burst of writes (an import across several sessions)
 *        must not push every good copy out.
 *   When `update` returns the store it was given, nothing is written and the file is not
 *   touched at all.
 *
 * The decision behind this is docs/decisions/0069-*.
 */
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { israelYmd } from './calendar.js';
import { logEvent } from './log-file.js';
import { writeJsonAtomic } from './write-json-atomic.js';

/** The directory, beside a store file, that holds its snapshots and set-aside copies. */
export const BACKUP_DIR = 'backups';

/** How many daily snapshots of one store are kept. */
export const DAILY_SNAPSHOTS_KEPT = 14;

/**
 * A store's verdict on a parsed document: the value it can work with, or why it cannot.
 * `dropped`, when set, says what the document holds that `value` does not (in words, for a
 * log line). Writing `value` back would lose it.
 */
export type Usable<T> = { ok: true; value: T; dropped?: string } | { ok: false; reason: string };

/**
 * A copy of a store file that `updateStoreFile` kept before it wrote over the file, as its
 * caller is told (DECISIONS #134): the web routes put it in their answer, so the browser can say
 * where the copy is.
 */
export interface KeptCopy {
  /** `set-aside`: the file could not be used and was MOVED here; a new one is being started.
   *  `before-drop`: the file was usable but held a part the write leaves out, and was COPIED. */
  kind: 'set-aside' | 'before-drop';
  /** Where the copy is: an absolute path in the store's `backups/` directory. */
  path: string;
}

/** Hears of each copy `updateStoreFile` kept. */
export type KeptListener = (copy: KeptCopy) => void;

type StoreRead<T> =
  | { status: 'missing' }
  /** The file is there and reading it failed (permissions, an I/O error). */
  | { status: 'unreadable'; error: unknown }
  /** The file was read and is not a store: not JSON, or `validate` said no. */
  | { status: 'unusable'; reason: string }
  | { status: 'ok'; value: T; dropped?: string };

export class StoreUnusableError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string
  ) {
    super(`${file} could not be used: ${reason}. It was left as it is, and nothing was written.`);
    this.name = 'StoreUnusableError';
  }
}

async function readStoreFile<T>(
  filePath: string,
  validate: (parsed: unknown) => Usable<T> | Promise<Usable<T>>
): Promise<StoreRead<T>> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'unreadable', error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // silent-ok: the caller logs the reason, without the text the parser quotes.
    return { status: 'unusable', reason: 'it is not valid JSON' };
  }
  const verdict = await validate(parsed);
  return verdict.ok
    ? {
        status: 'ok',
        value: verdict.value,
        ...(verdict.dropped ? { dropped: verdict.dropped } : {}),
      }
    : { status: 'unusable', reason: verdict.reason };
}

/**
 * Load a store to LOOK at it. `null` when there is no file, or when the file cannot be read or
 * used. Never throws and never changes the file. Anything but a missing file is said out loud,
 * followed by `consequence` (what this run does without the store).
 */
export async function lookAtStoreFile<T>(
  filePath: string,
  validate: (parsed: unknown) => Usable<T>,
  consequence: string
): Promise<T | null> {
  const name = path.basename(filePath);
  const read = await readStoreFile(filePath, validate);
  switch (read.status) {
    case 'missing':
      return null;
    case 'unreadable':
      logEvent('store.file_unusable', {
        msg: `[store] could not read ${name}. ${consequence} The file is left as it is.`,
        error: read.error,
        code: 'STORE_FILE_UNUSABLE',
        attrs: { file: name, problem: 'unreadable' },
      });
      return null;
    case 'unusable':
      logEvent('store.file_unusable', {
        msg: `[store] ${name} cannot be used: ${read.reason}. ${consequence} The file is left as it is.`,
        code: 'STORE_FILE_UNUSABLE',
        attrs: { file: name, problem: 'unusable' },
      });
      return null;
    case 'ok':
      if (read.dropped) {
        logEvent('store.file_unusable', {
          msg: `[store] ${name} holds ${read.dropped}. That part is passed over. The file is left as it is.`,
          code: 'STORE_FILE_UNUSABLE',
          attrs: { file: name, problem: 'entries' },
        });
      }
      return read.value;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/** The stem and extension of a store file: `sync-decisions` and `.json`. */
function nameParts(filePath: string): { dir: string; stem: string; ext: string } {
  const ext = path.extname(filePath);
  return { dir: path.dirname(filePath), stem: path.basename(filePath, ext), ext };
}

/** `backups/<stem>.<suffix><ext>` beside `filePath`. */
function backupPath(filePath: string, suffix: string): string {
  const { dir, stem, ext } = nameParts(filePath);
  return path.join(dir, BACKUP_DIR, `${stem}.${suffix}${ext}`);
}

/** The backup directory, created owner-only: it holds the same data as the store. */
async function ensureBackupDir(filePath: string): Promise<void> {
  await mkdir(path.join(path.dirname(filePath), BACKUP_DIR), { recursive: true, mode: 0o700 });
}

/**
 * A name in the backup directory that is not taken: `<stem>.<label>-<time><ext>`, or the same
 * with `-1`, `-2`… when two copies are made within one millisecond. A kept copy is never
 * overwritten, by a later copy either.
 */
async function freeKeptPath(filePath: string, label: string, now: number): Promise<string> {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  for (let n = 0; ; n++) {
    const candidate = backupPath(filePath, `${label}-${stamp}${n === 0 ? '' : `-${n}`}`);
    if (!(await exists(candidate))) return candidate;
  }
}

/**
 * Keep the file as it is now in the backup directory, by moving it (`move`: afterwards nothing
 * is at `filePath`, so nothing can overwrite the original) or by copying it. Returns where it
 * went. These copies are never pruned.
 */
async function keepOriginal(
  filePath: string,
  how: 'move' | 'copy',
  label: string,
  now: number
): Promise<string> {
  await ensureBackupDir(filePath);
  const target = await freeKeptPath(filePath, label, now);
  // A copy never replaces a file that appeared since the name was chosen.
  await (how === 'move'
    ? rename(filePath, target)
    : copyFile(filePath, target, constants.COPYFILE_EXCL));
  // Owner-only, like the store itself.
  // silent-ok: the copy is there either way, in a folder only the owner can open.
  await chmod(target, 0o600).catch(() => undefined);
  return target;
}

/** The daily snapshot names of `filePath` in its backup directory, oldest first. */
async function dailySnapshots(filePath: string): Promise<string[]> {
  const { dir, stem, ext } = nameParts(filePath);
  const names = await readdir(path.join(dir, BACKUP_DIR));
  // Exactly `<stem>.<YYYY-MM-DD><ext>`. A kept copy, a temp file and another store's snapshots
  // do not match, so pruning never reaches them.
  return names
    .filter((name) => {
      const day = name.slice(stem.length + 1, stem.length + 11);
      return /^\d{4}-\d{2}-\d{2}$/.test(day) && name === `${stem}.${day}${ext}`;
    })
    .sort();
}

/**
 * Copy the store as it stands to today's snapshot, unless today already has one or there is no
 * store yet. Then drop old snapshots: today's and the newest `DAILY_SNAPSHOTS_KEPT - 1` others
 * stay. Today's is never dropped, so a clock that was set back cannot make every write of the
 * day take and discard a snapshot.
 */
async function snapshotBeforeWrite(filePath: string, now: number): Promise<void> {
  const snapshot = backupPath(filePath, israelYmd(now));
  if ((await exists(snapshot)) || !(await exists(filePath))) return;

  await ensureBackupDir(filePath);
  // Copy to a temp name and rename, so a crash mid-copy cannot leave a truncated file that
  // then counts as "today already has one".
  const tmp = `${snapshot}.${randomUUID()}.tmp`;
  try {
    await copyFile(filePath, tmp, constants.COPYFILE_EXCL);
    await chmod(tmp, 0o600);
    await rename(tmp, snapshot);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }

  const others = (await dailySnapshots(filePath)).filter(
    (name) => name !== path.basename(snapshot)
  );
  const stale = others.slice(0, Math.max(0, others.length - (DAILY_SNAPSHOTS_KEPT - 1)));
  await Promise.all(
    stale.map((name) => rm(path.join(path.dirname(snapshot), name), { force: true }))
  );
}

/**
 * Load a store, apply `update`, and write the result. Returns what `update` returned.
 *
 * - No file: `update` gets `empty()`.
 * - A file that is there and cannot be read: THROWS before `update` runs. Nothing is written
 *   and the file stays where it is.
 * - `update` returns the very store it was given: nothing is written, and the file is not
 *   touched, whatever state it is in.
 * - Otherwise the result is written, and what was on disk is kept first (see the header): an
 *   unusable file is moved aside, a file with something to lose is copied, and the day's first
 *   write takes a snapshot. A snapshot that cannot be taken is logged and does not stop the
 *   write; a file that cannot be moved or copied aside DOES, because writing would destroy it.
 * - `onKept` hears of each set-aside or before-drop copy as soon as it exists, before the write
 *   (so a write that then fails still leaves its caller knowing where the copy went). The daily
 *   snapshot is routine and is not reported. It must not throw.
 */
export interface UpdateStoreOptions {
  onKept?: KeptListener;
  /** When true, an unusable file throws `StoreUnusableError` instead of being moved aside. */
  strict?: boolean;
}

export async function updateStoreFile<T>(
  filePath: string,
  validate: (parsed: unknown) => Usable<T> | Promise<Usable<T>>,
  empty: () => T,
  update: (store: T) => T | Promise<T>,
  now: number = Date.now(),
  onKeptOrOptions?: KeptListener | UpdateStoreOptions
): Promise<T> {
  const onKept = typeof onKeptOrOptions === 'function' ? onKeptOrOptions : onKeptOrOptions?.onKept;
  const strict = typeof onKeptOrOptions === 'object' ? (onKeptOrOptions?.strict ?? false) : false;

  const name = path.basename(filePath);
  const read = await readStoreFile(filePath, validate);
  if (read.status === 'unreadable') {
    throw new Error(
      `${name} is there and could not be read. It was left as it is, and nothing was written.`,
      { cause: read.error }
    );
  }
  if (read.status === 'unusable' && strict) {
    throw new StoreUnusableError(name, read.reason);
  }

  const before = read.status === 'ok' ? read.value : empty();
  const after = await update(before);
  if (after === before) return after;

  if (read.status === 'unusable') {
    const kept = await keepOriginal(filePath, 'move', 'set-aside', now);
    onKept?.({ kind: 'set-aside', path: kept });
    logEvent('store.file_unusable', {
      msg:
        `[store] ${name} could not be used: ${read.reason}. It was moved, unchanged, to ${kept} ` +
        `and a new ${name} is being started. Nothing was deleted. To bring its entries back: ` +
        `stop the app, repair that copy, add to it what the new ${name} has gained, and put it ` +
        `in place of the new one.`,
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: name, problem: 'unusable', kept: 'set-aside' },
    });
  } else if (read.status === 'ok' && read.dropped) {
    const kept = await keepOriginal(filePath, 'copy', 'before-drop', now);
    onKept?.({ kind: 'before-drop', path: kept });
    logEvent('store.file_unusable', {
      msg:
        `[store] ${name} holds ${read.dropped}, which is not carried into the file being ` +
        `written. A copy of the file as it was is at ${kept}.`,
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: name, problem: 'entries', kept: 'before-drop' },
    });
  }

  try {
    await snapshotBeforeWrite(filePath, now);
  } catch (error) {
    logEvent('store.snapshot_failed', {
      msg: `[store] could not snapshot ${name} before writing it. The write goes ahead.`,
      error,
      code: 'STORE_SNAPSHOT_FAILED',
      attrs: { file: name },
    });
  }
  await writeJsonAtomic(filePath, after);
  return after;
}
