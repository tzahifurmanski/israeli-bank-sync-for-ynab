/**
 * The app's log file, `data/logs/ynab-sync.log` (DECISIONS #125). This module is its ONE
 * writer.
 *
 * Before it, the server's and the worker's diagnostics existed only in the terminal that started
 * the app: once that was closed, a failed sync could not be diagnosed. Now every line the server
 * prints through `logServer`, and every line of the worker's stderr the server reads
 * (`logWorkerLine`, from `web/src/lib/sync-jobs.ts`), is printed as before AND appended here.
 *
 * WHAT MAY BE LOGGED. Diagnostics only: what went wrong, where, with which file, job, account id
 * or provider. Never a request body, a session row, a payee name or an amount. The helpers take a
 * message STRING and an optional error: an Error is written as its stack (and its causes), a
 * string as itself, and any other object only as its type, so a row handed in by mistake is never
 * serialized. What the log CAN hold beyond that is listed in DECISIONS #125 (YNAB account names a
 * worker diagnostic names, 1Password item names, session ids).
 *
 * RULES THE WRITER KEEPS
 * - Redaction twice: when an entry is queued, and again when it is written (a value registered in
 *   between is caught), each time BEFORE an over-long entry is cut, so a cut can never leave a
 *   fragment of a secret. Cutting at the queue bounds what a stalled disk can hold in memory.
 * - Control characters are shown, not obeyed: every C0 and C1 control but the tab, DEL and the
 *   Unicode line and paragraph separators are written as visible escapes (`\x1b`, `\u2028`), in
 *   the file and on the terminal, so text from a bank or a scraper cannot erase, recolour or
 *   forge a line. A newline continues the entry on an indented line.
 * - One writer per process, one promise chain: entries are queued and drained in order by one
 *   loop, so two writes never race a rotation and no line is split. The state lives on
 *   `globalThis`, so every copy of this module (Next bundles one per route) shares it.
 * - Rotation by size: before an entry would take the live file over `maxBytes`, the files shift
 *   (`.1` is the newest copy) and the oldest is dropped, so at most `maxFiles` files exist.
 * - Owner-only: the directory is 0700 and every file 0600, tightened if they already exist wider.
 *   A symbolic link at the directory or the file is refused, never followed.
 * - Never throws into the caller. A failed write prepares the directory afresh and tries once
 *   more (a directory deleted while the server runs costs nothing); a second failure is reported
 *   once on the terminal and those entries are dropped. A sync or a request never fails because
 *   of its log.
 * - At process exit, entries still queued are written synchronously. A batch whose write was
 *   already in progress at that moment can be lost.
 * - Only a configured process writes. The server configures the file at boot
 *   (`web/src/lib/server-boot.ts`). The worker never does: its `logServer` lines go to its stderr,
 *   which the server reads, redacts and writes here, tagged with the job id. The worker gets no
 *   file handle of its own.
 *
 * Line format: `<ISO time> <source>[ job=<id>] <level>: <text>`.
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { LOG_FILE_NAME, LOG_FILE_RELATIVE_PATH } from './log-path.js';
import { describeError, redact } from './redact.js';

export type LogLevel = 'error' | 'warn' | 'info';

/** The live file rotates before it would pass this size. */
export const LOG_MAX_BYTES = 1024 * 1024;

/** How many files are kept: the live one and `LOG_MAX_FILES - 1` rotated copies. */
export const LOG_MAX_FILES = 5;

/** One entry's text is cut at this many characters (after redaction). */
export const LOG_ENTRY_MAX_CHARS = 16 * 1024;

/** Entries held while a write is in progress; beyond this they are counted and dropped. */
export const MAX_QUEUED_ENTRIES = 5000;

/** Append, create if missing, owner-only, and never through a symbolic link. */
const APPEND_FLAGS =
  constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;

export interface LogFileOptions {
  /** The log directory (`<project root>/data/logs`). */
  dir: string;
  /** Tests only: a smaller size and count, to see rotation. */
  maxBytes?: number;
  maxFiles?: number;
}

interface Entry {
  at: Date;
  source: 'server' | 'worker';
  level: LogLevel | 'stderr';
  jobId: string | undefined;
  /** Already redacted and cut once, when it was queued. */
  text: string;
}

interface LogFileState {
  dir: string | null;
  maxBytes: number;
  maxFiles: number;
  queue: Entry[];
  dropped: number;
  draining: Promise<void> | null;
  /** The directory and live file have been created or tightened for `dir`. */
  prepared: boolean;
  /** The last write failed: the next failure is not reported again. */
  failing: boolean;
}

const STATE_KEY = '__ynabSyncLogFile';
const EXIT_HOOK_KEY = '__ynabSyncLogFileExitHook';

function logState(): LogFileState {
  const g = globalThis as typeof globalThis & { [STATE_KEY]?: LogFileState };
  g[STATE_KEY] ??= {
    dir: null,
    maxBytes: LOG_MAX_BYTES,
    maxFiles: LOG_MAX_FILES,
    queue: [],
    dropped: 0,
    draining: null,
    prepared: false,
    failing: false,
  };
  return g[STATE_KEY];
}

/**
 * Point this process's log at `options.dir`, or stop writing one (`null`). The server calls it
 * once at boot; nothing else in production does. Entries already queued go to the new place.
 */
export function configureLogFile(options: LogFileOptions | null): void {
  const s = logState();
  s.dir = options?.dir ?? null;
  s.maxBytes = Math.max(1, options?.maxBytes ?? LOG_MAX_BYTES);
  s.maxFiles = Math.max(2, Math.floor(options?.maxFiles ?? LOG_MAX_FILES));
  s.prepared = false;
  s.failing = false;
  if (s.dir !== null) ensureExitHook();
}

/** Resolves once every entry queued so far has been written (or dropped). Never rejects. */
export function flushLogFile(): Promise<void> {
  return logState().draining ?? Promise.resolve();
}

/**
 * The log file's path relative to the project root, when this process writes one and its last
 * write did not fail; else null. The server hands it to the screens, which name the file only
 * when it is really there to read.
 */
export function activeLogFile(): string | null {
  const s = logState();
  return s.dir !== null && !s.failing ? LOG_FILE_RELATIVE_PATH : null;
}

/** Tests only: the text length of each queued entry. */
export function __queuedLogEntryLengthsForTests(): number[] {
  return logState().queue.map((entry) => entry.text.length);
}

/**
 * Every C0 and C1 control but the tab and the newline, DEL, and the Unicode line and paragraph
 * separators (U+0085 NEL is in C1). A code-point test, not a regular expression: a character
 * class of controls is what `no-control-regex` exists to question.
 */
export function isControlCodePoint(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/** Show the control characters of `text` as visible escapes; a CRLF counts as a newline. */
function escapeControls(text: string): string {
  let out = '';
  for (const ch of text.replace(/\r\n/g, '\n')) {
    const code = ch.codePointAt(0) ?? 0;
    if (!isControlCodePoint(code)) out += ch;
    else if (code < 0x100) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return out;
}

/** Cut an over-long text, saying how much went. The caller has already redacted it. */
function clip(text: string): string {
  if (text.length <= LOG_ENTRY_MAX_CHARS) return text;
  const cut = text.length - LOG_ENTRY_MAX_CHARS;
  return `${text.slice(0, LOG_ENTRY_MAX_CHARS)} … [cut ${cut} characters]`;
}

/**
 * The text of an error-ish value, for a log line: an Error's stack (its message included) and up
 * to three causes, a string as is, a primitive as text, anything else as its type only.
 */
function detailText(detail: unknown, depth = 0): string {
  if (detail instanceof Error) {
    const own = detail.stack ?? `${detail.name}: ${detail.message}`;
    const cause = (detail as { cause?: unknown }).cause;
    return cause !== undefined && depth < 3
      ? `${own}\ncaused by: ${detailText(cause, depth + 1)}`
      : own;
  }
  if (typeof detail === 'string') return detail;
  if (detail === null || typeof detail !== 'object') return String(detail);
  return Object.prototype.toString.call(detail); // never the content: "[object Object]"
}

function enqueue(entry: Entry): void {
  const s = logState();
  if (s.dir === null) return;
  if (s.queue.length >= MAX_QUEUED_ENTRIES) {
    s.dropped++;
    return;
  }
  s.queue.push(entry);
  s.draining ??= drain(s);
}

/**
 * Print a server diagnostic as before (`console.error`, or `console.warn` for a warning) and
 * append it to the log file. `error` is the caught value, if any; `jobId` tags a line about a
 * sync job. Both the printed and the written text are redacted. Never throws.
 */
export function logServer(
  level: LogLevel,
  message: string,
  options: { error?: unknown; jobId?: string } = {}
): void {
  try {
    const detail = 'error' in options ? redact(detailText(options.error)) : undefined;
    const text = redact(message);
    const print = level === 'warn' ? console.warn : console.error;
    if (detail === undefined) print(escapeControls(text));
    else print(escapeControls(text), escapeControls(detail));
    enqueue({
      at: new Date(),
      source: 'server',
      level,
      jobId: options.jobId,
      text: clip(detail === undefined ? text : `${text}: ${detail}`),
    });
  } catch {
    // A diagnostic must never break the code that wanted to report something.
  }
}

/**
 * `logServer` for a process `'exit'` listener, where nothing asynchronous finishes: a queued
 * entry would be taken by a drain whose write never completes, and a pipe drops a pending print.
 * So the line is printed with a synchronous write to stderr and appended synchronously, with
 * whatever else is still queued, by the exit path's own writer. Redacted and escaped like
 * `logServer`. Call it ONLY from an exit listener (demo mode's network-guard report). Never throws.
 */
export function logServerAtExit(level: LogLevel, message: string): void {
  try {
    const text = redact(message);
    try {
      writeSync(2, `${escapeControls(text)}\n`);
    } catch {
      // stderr already gone: the file below is the only record
    }
    const s = logState();
    if (s.dir === null) return;
    s.queue.push({ at: new Date(), source: 'server', level, jobId: undefined, text: clip(text) });
    writeQueuedSync();
  } catch {
    // As above.
  }
}

/**
 * One line of a sync worker's stderr, as the server read it (already redacted by the caller):
 * printed as before (`[sync-cli] <line>`) and appended, tagged `worker` and with the job id.
 * Redacted again here. Never throws.
 */
export function logWorkerLine(jobId: string, line: string): void {
  try {
    const text = redact(line);
    console.error('[sync-cli]', escapeControls(text));
    enqueue({ at: new Date(), source: 'worker', level: 'stderr', jobId, text: clip(text) });
  } catch {
    // As above.
  }
}

/**
 * The written form of one entry: redacted again, controls escaped, cut, one line plus indented
 * continuation lines.
 */
function formatEntry(entry: Entry): string {
  const text = clip(escapeControls(redact(entry.text))); // redact before any cut
  const job = entry.jobId !== undefined ? ` job=${entry.jobId}` : '';
  const head = `${entry.at.toISOString()} ${entry.source}${job} ${entry.level}:`;
  return `${head} ${text.replace(/\n/g, '\n    ')}\n`;
}

/** The one loop that writes: whatever is queued, in order, until the queue is empty. */
async function drain(s: LogFileState): Promise<void> {
  try {
    while (s.queue.length > 0) {
      const batch = s.queue.splice(0, s.queue.length);
      if (s.dropped > 0) {
        batch.unshift({
          at: new Date(),
          source: 'server',
          level: 'warn',
          jobId: undefined,
          text: `[log] ${s.dropped} entries were dropped while the log was busy`,
        });
        s.dropped = 0;
      }
      const lines = batch.map(formatEntry);
      const progress = { written: 0 };
      try {
        await writeEntries(s, lines, progress);
        s.failing = false;
      } catch {
        // The directory may have been deleted or replaced while the server runs: prepare it
        // afresh and write what is left once more.
        s.prepared = false;
        try {
          await writeEntries(s, lines.slice(progress.written), { written: 0 });
          s.failing = false;
        } catch (error) {
          if (!s.failing) {
            s.failing = true;
            console.error(
              `[log] could not write to the log file in ${s.dir ?? '(none)'}; these lines are only on the terminal until it can:`,
              describeError(error)
            );
          }
        }
      }
    }
  } finally {
    // Synchronously after the last check: an entry queued from here on starts a new drain.
    s.draining = null;
  }
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** `lstat`, or null when there is nothing there. */
async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function refuseLink(target: string): Error {
  return new Error(`${target} is a symbolic link; the log does not follow links`);
}

/**
 * Create or tighten the directory (0700) and an existing live file (0600). A symbolic link at
 * either is refused: tightening or appending through it would act on whatever it points at.
 */
async function prepare(dir: string, file: string): Promise<void> {
  if ((await lstatOrNull(dir))?.isSymbolicLink()) throw refuseLink(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const existing = await lstatOrNull(file);
  if (existing?.isSymbolicLink()) throw refuseLink(file);
  if (existing) await chmod(file, 0o600);
}

async function renameIfThere(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Shift the files one place: `.i` becomes `.i+1` and the live file `.1`. The oldest copy,
 * `.(maxFiles - 1)`, is replaced by the rename onto it (a rename replaces its target), so at most
 * `maxFiles` files ever exist.
 */
async function rotate(dir: string, maxFiles: number): Promise<void> {
  const at = (n: number): string => path.join(dir, `${LOG_FILE_NAME}.${n}`);
  for (let n = maxFiles - 2; n >= 1; n--) await renameIfThere(at(n), at(n + 1));
  await renameIfThere(path.join(dir, LOG_FILE_NAME), at(1));
}

/** Append `lines` in order, rotating as needed; `progress.written` counts the lines on disk. */
async function writeEntries(
  s: LogFileState,
  lines: string[],
  progress: { written: number }
): Promise<void> {
  const dir = s.dir;
  if (dir === null) return; // switched off while these waited
  const file = path.join(dir, LOG_FILE_NAME);
  if (!s.prepared) {
    await prepare(dir, file);
    s.prepared = true;
  }

  let used = await sizeOf(file);
  let chunk = '';
  let chunkBytes = 0;
  let chunkLines = 0;
  const flush = async (): Promise<void> => {
    if (!chunk) return;
    await appendFile(file, chunk, { mode: 0o600, flag: APPEND_FLAGS });
    progress.written += chunkLines;
  };
  for (const line of lines) {
    const bytes = Buffer.byteLength(line);
    if (used + chunkBytes > 0 && used + chunkBytes + bytes > s.maxBytes) {
      await flush();
      await rotate(dir, s.maxFiles);
      used = 0;
      chunk = '';
      chunkBytes = 0;
      chunkLines = 0;
    }
    chunk += line;
    chunkBytes += bytes;
    chunkLines++;
  }
  await flush();
}

/** Register, once per process, the exit hook that writes what is still queued. */
function ensureExitHook(): void {
  const g = globalThis as typeof globalThis & { [EXIT_HOOK_KEY]?: boolean };
  if (g[EXIT_HOOK_KEY]) return;
  g[EXIT_HOOK_KEY] = true;
  process.on('exit', writeQueuedSync);
}

/**
 * The exit hook: an 'exit' listener cannot wait for a promise, so the entries still queued are
 * appended synchronously (no rotation; the next start rotates). Nothing is reported: the process
 * is ending.
 */
function writeQueuedSync(): void {
  const s = logState();
  if (s.dir === null || s.queue.length === 0) return;
  try {
    const file = path.join(s.dir, LOG_FILE_NAME);
    const lines = s.queue.splice(0, s.queue.length).map(formatEntry).join('');
    mkdirSync(s.dir, { recursive: true, mode: 0o700 });
    if (lstatSync(s.dir).isSymbolicLink()) return;
    const fd = openSync(file, APPEND_FLAGS, 0o600);
    try {
      writeSync(fd, lines);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The process is exiting; there is no one left to tell.
  }
}
