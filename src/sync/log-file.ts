/**
 * The app's log, `data/logs/events.jsonl` (DECISIONS #125, #170). This module is its ONE writer.
 *
 * Every line is one JSON record (`./log-record.ts`) of an event in the catalogue
 * (`./log-events.ts`). It is printed to the terminal as text and appended here, so a failure can
 * still be explained after the terminal is gone. Three ways in:
 *   - `logEvent(event, fields)`: the way to log. The catalogue gives the level and the attributes.
 *   - `logServer(level, message, …)`: the older helper, kept until its last call site has moved.
 *     It writes a `log.message` record with the text and nothing to search on.
 *   - `logWorkerOutput(jobId, line)`: a line of the worker's stderr the server read. A line the
 *     worker made with `workerRecordLine` becomes the record it holds (DECISIONS #173); any other
 *     is `logWorkerLine`, a `worker.stderr` record with the text.
 * `logEventAtExit` and `logServerAtExit` are for a process `'exit'` listener only.
 * A record takes its trace and span from the running code (`./trace-context.ts`).
 *
 * WHAT MAY BE LOGGED. Diagnostics only: what went wrong, where, with which file, job, account id
 * or provider. Never a request body, a session row, a payee name or an amount. An Error is
 * written as its name, message, stack and causes, a string as itself, and any other object only
 * as its type, so a row handed in by mistake is never serialized. What the log CAN hold beyond
 * that is listed in DECISIONS #125 (YNAB account names a worker diagnostic names, 1Password item
 * names, session ids).
 *
 * RULES THE WRITER KEEPS
 * - Redaction twice: when a record is queued, and again when it is written (a value registered in
 *   between is caught), each time on the texts, before they become JSON. The first pass
 *   (`sealRecord`) also cuts them, after redacting, which bounds what a stalled disk can hold in
 *   memory; the second (`resealRecord`) never cuts again.
 * - Control characters are shown, not obeyed: every C0 and C1 control but the tab, DEL and the
 *   Unicode line and paragraph separators are written as visible escapes (`\x1b`, `\u2028`), in
 *   the file and on the terminal, so text from a bank or a scraper cannot erase, recolour or
 *   forge a line.
 * - One writer per process, one promise chain: records are queued and drained in order by one
 *   loop, so two writes never race a rotation and no line is split. The state lives on
 *   `globalThis`, so every copy of this module (Next bundles one per route) shares it.
 * - Rotation by size: before a record would take the live file over `maxBytes`, the files shift
 *   (`.1` is the newest copy) and the oldest is dropped, so at most `maxFiles` files exist.
 * - Owner-only: the directory is 0700 and every file 0600, tightened if they already exist wider.
 *   A symbolic link at the directory or the file is refused, never followed.
 * - Never throws into the caller. A failed write prepares the directory afresh and tries once
 *   more (a directory deleted while the server runs costs nothing); a second failure is reported
 *   once on the terminal and those records are dropped. A sync or a request never fails because
 *   of its log.
 * - A gap is said, not hidden: the count of records lost to a full queue or a failed write is
 *   itself a record (`log.records_lost`), written as soon as writing works again.
 * - A record that repeats is written `REPEAT_LIMIT` times in a window and then counted: one
 *   `log.repeated` record says how many more there were. The terminal still shows each one.
 * - At process exit, records still queued are written synchronously. A batch whose write was
 *   already in progress at that moment can be lost.
 * - Only a configured process writes. The server configures the file at boot
 *   (`web/src/lib/server-boot.ts`). The worker never does: its own log lines and records go to its
 *   stderr, which the server reads, checks, redacts and writes here, tagged with the job id. The
 *   worker gets no file handle of its own.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, open, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { isErrorCode, type ErrorCode } from './error-codes.js';
import {
  eventInfo,
  LOG_EVENTS,
  type AttrsOf,
  type LogEventName,
  type LogLevel,
  type WorkerEventName,
} from './log-events.js';
import { LOG_FILE_NAME, LOG_FILE_RELATIVE_PATH } from './log-path.js';
import {
  describeThrown,
  errorText,
  escapeControls,
  LOG_RECORD_VERSION,
  parseLogRecord,
  redactForLog,
  resealRecord,
  sealRecord,
  type UnsealedAttrs,
  type LogRecord,
  type LogService,
} from './log-record.js';
import { describeError } from './redact.js';
import { currentTrace } from './trace-context.js';

export type { LogLevel } from './log-events.js';
export { isControlCodePoint, LOG_ENTRY_MAX_CHARS } from './log-record.js';

/** The live file rotates before it would pass this size. */
export const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** How many files are kept: the live one and `LOG_MAX_FILES - 1` rotated copies. */
export const LOG_MAX_FILES = 10;

/** Records held while a write is in progress; beyond this they are counted and dropped. */
export const MAX_QUEUED_ENTRIES = 5000;

/** How many equal records are written before the rest of the window's are only counted. */
export const REPEAT_LIMIT = 5;

/** How long equal records are counted together. */
export const REPEAT_WINDOW_MS = 60_000;

/** How many different records a window compares; past it, new ones are written uncounted. */
const MAX_REPEAT_KEYS = 500;

/** Append, create if missing, owner-only, and never through a symbolic link. */
const APPEND_FLAGS =
  constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;

export interface LogFileOptions {
  /** The log directory (`<project root>/data/logs`). */
  dir: string;
  /** Tests only: a smaller size and count, to see rotation. */
  maxBytes?: number;
  maxFiles?: number;
  /** Tests only: a shorter window, to see repeats counted. */
  repeatWindowMs?: number;
}

/** One record of the current window: how often it came, and how many of those were not written. */
interface Repeat {
  record: LogRecord;
  seen: number;
  suppressed: number;
}

/** Records lost since the last one that was written, and since when. */
interface Loss {
  count: number;
  since: string;
}

interface LogFileState {
  /** One server run: stamped on every record it writes. */
  bootId: string;
  dir: string | null;
  maxBytes: number;
  maxFiles: number;
  repeatWindowMs: number;
  /** Already sealed once (redacted, cut), when they were queued. */
  queue: LogRecord[];
  dropped: Loss | null;
  unwritten: Loss | null;
  repeats: Map<string, Repeat>;
  repeatTimer: NodeJS.Timeout | null;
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
    bootId: randomBytes(8).toString('hex'),
    dir: null,
    maxBytes: LOG_MAX_BYTES,
    maxFiles: LOG_MAX_FILES,
    repeatWindowMs: REPEAT_WINDOW_MS,
    queue: [],
    dropped: null,
    unwritten: null,
    repeats: new Map(),
    repeatTimer: null,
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
  s.repeatWindowMs = options?.repeatWindowMs ?? REPEAT_WINDOW_MS;
  s.repeats.clear();
  if (s.repeatTimer) clearTimeout(s.repeatTimer);
  s.repeatTimer = null;
  s.dropped = null;
  s.unwritten = null;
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

/** This server run's id, on every record it writes. */
export function logBootId(): string {
  return logState().bootId;
}

/** Tests only: the size of each queued record. */
export function __queuedLogEntryLengthsForTests(): number[] {
  return logState().queue.map((record) => JSON.stringify(record).length);
}

/** Add `count` to a loss, or start one now. */
const addLoss = (loss: Loss | null, count: number): Loss => ({
  count: (loss?.count ?? 0) + count,
  since: loss?.since ?? new Date().toISOString(),
});

function enqueue(record: LogRecord): void {
  const s = logState();
  if (s.dir === null || isCountedRepeat(s, record)) return;
  push(s, record);
}

function push(s: LogFileState, record: LogRecord): void {
  if (s.queue.length >= MAX_QUEUED_ENTRIES) {
    s.dropped = addLoss(s.dropped, 1);
    return;
  }
  s.queue.push(record);
  s.draining ??= drain(s);
}

/**
 * True when `record` came `REPEAT_LIMIT` times already in this window (or as often as its event
 * allows): it is counted, not written.
 * Two records are the same when everything but their time and their place in a trace is.
 */
function isCountedRepeat(s: LogFileState, record: LogRecord): boolean {
  const { event, level, msg, jobId, sessionId, accountId, provider, error, attrs } = record;
  const what = [error?.code, error?.name, error?.message];
  const key = JSON.stringify([
    event,
    level,
    msg,
    jobId,
    sessionId,
    accountId,
    provider,
    what,
    attrs,
  ]);
  const known = s.repeats.get(key);
  if (!known) {
    if (s.repeats.size < MAX_REPEAT_KEYS) {
      s.repeats.set(key, { record, seen: 1, suppressed: 0 });
      s.repeatTimer ??= setTimeout(() => {
        closeRepeatWindow(s);
      }, s.repeatWindowMs).unref();
    }
    return false;
  }
  known.seen++;
  if (known.seen <= (eventInfo(event)?.repeats ?? REPEAT_LIMIT)) return false;
  known.suppressed++;
  return true;
}

/** End the window: one `log.repeated` record for each record that was counted instead of written. */
function closeRepeatWindow(s: LogFileState): void {
  for (const record of takeRepeatNotes(s)) push(s, record);
}

function takeRepeatNotes(s: LogFileState): LogRecord[] {
  if (s.repeatTimer) clearTimeout(s.repeatTimer);
  s.repeatTimer = null;
  const counted = [...s.repeats.values()].filter((repeat) => repeat.suppressed > 0);
  s.repeats.clear();
  return counted.map(({ record, suppressed }) => {
    const note = makeRecord(
      'server',
      'log.repeated',
      LOG_EVENTS['log.repeated'].level,
      `repeated ${suppressed} more`,
      {
        jobId: record.jobId,
        sessionId: record.sessionId,
        accountId: record.accountId,
        provider: record.provider,
        attrs: { of: record.event, count: suppressed },
        trace: null,
      }
    );
    // Added after sealing: this text was cut when it was queued, and a second cut would count
    // the first one's note instead of what was lost.
    return { ...note, msg: `${note.msg}: ${record.msg}` };
  });
}

/** What a record can carry beside its event, level and message. */
interface RecordFields {
  jobId?: string | undefined;
  sessionId?: string | undefined;
  accountId?: string | undefined;
  provider?: string | undefined;
  durationMs?: number | undefined;
  /** The caught value. */
  error?: unknown;
  code?: ErrorCode | undefined;
  attrs?: Readonly<Record<string, UnsealedAttrs[string] | undefined>> | undefined;
  /** `null` for a record about the log itself, which belongs to no operation. */
  trace?: null;
}

/** `fields` without the ones that are undefined. */
function present<T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** The sealed record of something that happened now, in the running code's trace. */
function makeRecord(
  service: LogService,
  event: LogEventName,
  level: LogLevel,
  msg: string,
  fields: RecordFields = {}
): LogRecord {
  const { jobId, sessionId, accountId, provider, durationMs, attrs } = fields;
  const hasError = 'error' in fields || fields.code !== undefined;
  const trace = fields.trace === null ? undefined : currentTrace();
  return sealRecord({
    v: LOG_RECORD_VERSION,
    ts: new Date().toISOString(),
    level,
    event,
    msg,
    service,
    bootId: logState().bootId,
    ...(trace ? present({ ...trace }) : {}),
    ...present({ jobId, sessionId, accountId, provider, durationMs }),
    ...(hasError
      ? { error: describeThrown('error' in fields ? fields.error : msg, fields.code ?? 'UNCODED') }
      : {}),
    ...(attrs ? { attrs: present(attrs) as UnsealedAttrs } : {}),
  });
}

/** Print a record for the person at the terminal: its message, then the error if it has one. */
function printRecord(record: LogRecord, hasDetail: boolean): void {
  if (eventInfo(record.event)?.fileOnly) return;
  const print = record.level === 'warn' ? console.warn : console.error;
  if (hasDetail && record.error) print(record.msg, errorText(record.error));
  else print(record.msg);
}

/** What `logEvent` takes beside the event's name. A caught value never comes without its code. */
export type EventFields<E extends LogEventName> = EventContext<E> &
  ({ error: unknown; code: ErrorCode } | { error?: never; code?: ErrorCode });

interface EventContext<E extends LogEventName> {
  /** For a person: one line, no payee, no amount. */
  msg: string;
  attrs?: AttrsOf<E>;
  jobId?: string | undefined;
  sessionId?: string | undefined;
  /** The YNAB account's id, never its name. */
  accountId?: string | undefined;
  provider?: string | undefined;
  durationMs?: number | undefined;
}

/** The events whose level the catalogue fixes: the ones a caller may log. */
export type LoggableEvent = {
  [E in LogEventName]: (typeof LOG_EVENTS)[E]['level'] extends LogLevel ? E : never;
}[LogEventName];

/**
 * Log one event of the catalogue: printed as text (unless the catalogue says `fileOnly`) and
 * appended as a record, both redacted. The catalogue fixes its level and the attributes it may
 * carry. Never throws.
 */
export function logEvent<E extends LoggableEvent>(event: E, fields: EventFields<E>): void {
  try {
    const record = makeRecord('server', event, LOG_EVENTS[event].level, fields.msg, fields);
    printRecord(record, 'error' in fields);
    enqueue(record);
  } catch {
    // A diagnostic must never break the code that wanted to report something.
  }
}

/**
 * The older helper: print a server diagnostic (`console.error`, or `console.warn` for a warning)
 * and append it as a `log.message` record. `error` is the caught value, if any; `jobId` tags a
 * line about a sync job. New code uses `logEvent`. Never throws.
 */
export function logServer(
  level: LogLevel,
  message: string,
  options: { error?: unknown; jobId?: string } = {}
): void {
  try {
    const record = makeRecord('server', 'log.message', level, message, options);
    printRecord(record, 'error' in options);
    enqueue(record);
  } catch {
    // As above.
  }
}

/** Print and append one record synchronously, with whatever else is still queued. */
function recordAtExit(record: LogRecord): void {
  try {
    writeSync(2, `${record.msg}\n`);
  } catch {
    // stderr already gone: the file below is the only record
  }
  const s = logState();
  if (s.dir === null) return;
  s.queue.push(record);
  writeQueuedSync();
}

/**
 * `logServer` for a process `'exit'` listener, where nothing asynchronous finishes: a queued
 * record would be taken by a drain whose write never completes, and a pipe drops a pending print.
 * So the line is printed with a synchronous write to stderr and appended synchronously, with
 * whatever else is still queued, by the exit path's own writer. Redacted and escaped like
 * `logServer`. Call it ONLY from an exit listener (demo mode's network-guard report). Never throws.
 */
export function logServerAtExit(level: LogLevel, message: string): void {
  try {
    recordAtExit(makeRecord('server', 'log.message', level, message));
  } catch {
    // As above.
  }
}

/** `logEvent` for a process `'exit'` listener (see `logServerAtExit`). Never throws. */
export function logEventAtExit<E extends LoggableEvent>(event: E, fields: EventFields<E>): void {
  try {
    recordAtExit(makeRecord('server', event, LOG_EVENTS[event].level, fields.msg, fields));
  } catch {
    // As above.
  }
}

/**
 * One line of a sync worker's stderr, as the server read it: printed as before (`[sync-cli] <line>`) and appended as a `worker.stderr` record with the job
 * id, redacted in both. Never throws.
 */
export function logWorkerLine(jobId: string, line: string): void {
  try {
    console.error('[sync-cli]', escapeControls(redactForLog(line)));
    enqueue(
      makeRecord('worker', 'worker.stderr', LOG_EVENTS['worker.stderr'].level, line, { jobId })
    );
  } catch {
    // As above.
  }
}

/** What opens a line of the worker's stderr that holds a record. */
const WORKER_RECORD_PREFIX = '@log ';

/** How the worker's code logs: `logEvent` for the events a worker may write. */
export type WorkerLog = <E extends WorkerEventName>(event: E, fields: EventFields<E>) => void;

/** The `WorkerLog` of code that runs with no log: it writes nothing. */
export const NO_WORKER_LOG: WorkerLog = () => undefined;

/**
 * An event as one line for the worker's stderr, already redacted, with the trace of the running
 * code. Stderr, never stdout: a line there re-arms the server's watchdog and marks a OneZero
 * token as used. Never throws.
 */
export function workerRecordLine<E extends WorkerEventName>(
  event: E,
  fields: EventFields<E>
): string {
  try {
    const record = makeRecord('worker', event, LOG_EVENTS[event].level, fields.msg, fields);
    return `${WORKER_RECORD_PREFIX}${JSON.stringify(record)}`;
  } catch {
    // The crash handlers call this: a text is better than a second crash.
    return escapeControls(redactForLog(fields.msg)).replace(/\n/g, ' ');
  }
}

const SPAN_ID = /^[0-9a-f]{16}$/;

/**
 * The record in a line `workerRecordLine` made, checked and stamped by the server, or null for any
 * other line. The worker shares its stderr with a scraper library and a browser, so nothing in it
 * is taken on trust: the event must be one a worker may write, at its own level, with a known
 * code, and the server run, the job and the trace are the server's own (it runs in the job's).
 */
function workerRecord(jobId: string, line: string): LogRecord | null {
  if (!line.startsWith(WORKER_RECORD_PREFIX)) return null;
  const record = parseLogRecord(line.slice(WORKER_RECORD_PREFIX.length));
  if (!record) return null;
  const info = eventInfo(record.event);
  if (!info?.worker || info.level !== record.level) return null;
  if (record.error && !isErrorCode(record.error.code)) return null;
  if (record.durationMs !== undefined && !Number.isFinite(record.durationMs)) return null;
  if (record.provider !== undefined && typeof record.provider !== 'string') return null;
  const { traceId: _trace, spanId, parentSpanId, ...rest } = record;
  const job = currentTrace();
  const ownSpan = SPAN_ID.test(spanId ?? '') && SPAN_ID.test(parentSpanId ?? '');
  return sealRecord({
    ...rest,
    service: 'worker',
    bootId: logState().bootId,
    jobId,
    ...(job ? present({ ...job }) : {}),
    ...(job && ownSpan ? present({ spanId, parentSpanId }) : {}),
  });
}

/**
 * One line of a sync worker's stderr, as the server read it: the record it holds, or else the line
 * itself (`logWorkerLine`). Call it inside the job's trace. Never throws.
 */
export function logWorkerOutput(jobId: string, line: string): void {
  try {
    // A library can print without ending its line, and a record then starts in the middle of one.
    const at = line.indexOf(`${WORKER_RECORD_PREFIX}{`);
    if (at > 0) {
      logWorkerLine(jobId, line.slice(0, at));
      logWorkerOutput(jobId, line.slice(at));
      return;
    }
    const record = workerRecord(jobId, line);
    if (!record) {
      logWorkerLine(jobId, line);
      return;
    }
    printRecord(record, true);
    enqueue(record);
  } catch {
    // As above.
  }
}

/** The written form of one record: sealed again (a secret may be known by now), as one line. */
const formatLine = (record: LogRecord): string => `${JSON.stringify(resealRecord(record))}\n`;

const lossRecord = (loss: Loss, reason: string): LogRecord =>
  makeRecord(
    'server',
    'log.records_lost',
    LOG_EVENTS['log.records_lost'].level,
    `[log] ${loss.count} records were lost: ${reason}`,
    {
      code: 'LOG_RECORDS_LOST',
      attrs: { count: loss.count, since: loss.since, reason },
      trace: null,
    }
  );

/** The one loop that writes: whatever is queued, in order, until the queue is empty. */
async function drain(s: LogFileState): Promise<void> {
  try {
    while (s.queue.length > 0) {
      const batch = s.queue.splice(0, s.queue.length);
      if (s.dropped) batch.unshift(lossRecord(s.dropped, 'the queue was full'));
      s.dropped = null;
      const gap = s.unwritten;
      if (gap) batch.unshift(lossRecord(gap, 'the log could not be written'));
      const lines = batch.map(formatLine);
      const progress = { written: 0 };
      const retry = { written: 0 };
      try {
        await writeEntries(s, lines, progress);
        s.failing = false;
        s.unwritten = null;
      } catch {
        // The directory may have been deleted or replaced while the server runs: prepare it
        // afresh and write what is left once more.
        s.prepared = false;
        try {
          await writeEntries(s, lines.slice(progress.written), retry);
          s.failing = false;
          s.unwritten = null;
        } catch (error) {
          s.prepared = false;
          const written = progress.written + retry.written;
          // The note about an earlier gap is not a record of its own: it is counted again.
          const gapWaits = gap !== null && written === 0;
          s.unwritten = addLoss(gapWaits ? gap : null, lines.length - written - (gapWaits ? 1 : 0));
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
    // Synchronously after the last check: a record queued from here on starts a new drain.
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
 * Returns whether the live file ends in the middle of a line, as a crash or a full disk leaves it:
 * the next record must then start a line of its own, or both would be unreadable.
 */
async function prepare(dir: string, file: string): Promise<boolean> {
  if ((await lstatOrNull(dir))?.isSymbolicLink()) throw refuseLink(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const existing = await lstatOrNull(file);
  if (existing?.isSymbolicLink()) throw refuseLink(file);
  if (!existing) return false;
  await chmod(file, 0o600);
  return endsMidLine(file);
}

async function endsMidLine(file: string): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    await handle.close();
  }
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
  let chunk = '';
  if (!s.prepared) {
    if (await prepare(dir, file)) chunk = '\n';
    s.prepared = true;
  }

  let used = await sizeOf(file);
  let chunkBytes = chunk.length;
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
  if (s.dir === null) return;
  // Straight into the queue: `push` would start a drain, whose write never finishes here.
  s.queue.push(...takeRepeatNotes(s));
  if (s.unwritten) s.queue.unshift(lossRecord(s.unwritten, 'the log could not be written'));
  if (s.dropped) s.queue.push(lossRecord(s.dropped, 'the queue was full'));
  s.unwritten = null;
  s.dropped = null;
  if (s.queue.length === 0) return;
  try {
    const file = path.join(s.dir, LOG_FILE_NAME);
    // A write still in progress may leave its last line unfinished: start on a new one.
    const start = s.draining === null ? '' : '\n';
    const lines = start + s.queue.splice(0, s.queue.length).map(formatLine).join('');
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
