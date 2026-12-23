/**
 * One record of the app's log (DECISIONS #170): its shape, how it is made safe to write, how it is
 * read back, and how it reads as a line of text. `./log-file.ts` writes them, `./log-reader.ts`
 * reads them. Pure.
 *
 * SAFE TO WRITE. `sealRecord` rebuilds a record from the fields named here, so nothing else can
 * ride along. Every free text goes through `redact()` BEFORE the record becomes JSON: a secret
 * that JSON escaped (a quote, a backslash) no longer looks like itself, and a replacement made in
 * the JSON could break it. Controls become visible escapes, and the texts share one length limit,
 * cut only after redaction. A machine id is the one exception: it is redacted only when all of it
 * is a secret, because a short numeric secret can occur inside a random id by chance and would
 * break every join on it. It is recognised by its exact shape (`isMachineId`), so nothing else gets
 * the exception.
 */
import { homedir } from 'node:os';
import type { ErrorCode } from './error-codes.js';
import { eventInfo, type AttrKind, type LogEventName, type LogLevel } from './log-events.js';
import { redact, redactCutEnd } from './redact.js';

/** The record format. A reader skips a record of a version it does not know. */
export const LOG_RECORD_VERSION = 1;

/** One record's texts together are cut at this many characters (after redaction). */
export const LOG_ENTRY_MAX_CHARS = 16 * 1024;

export type LogService = 'server' | 'worker';

export interface LoggedCause {
  name?: string;
  message: string;
  /** The system's own code (`ECONNREFUSED`), when the error carries one. */
  errno?: string;
  stack?: string;
}

export interface LoggedError extends LoggedCause {
  code: ErrorCode;
  causes?: LoggedCause[];
}

/** As written. A list of ids is one text by then (`AttrKind`, `./log-events.ts`). */
export type LogAttrs = Record<string, string | number | boolean>;

/** As logged, before `sealRecord`. */
export type UnsealedAttrs = Record<string, string | number | boolean | readonly string[]>;

export interface LogRecord {
  v: typeof LOG_RECORD_VERSION;
  /** ISO 8601, UTC. */
  ts: string;
  level: LogLevel;
  event: LogEventName;
  msg: string;
  service: LogService;
  /** One server run. */
  bootId: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  jobId?: string;
  sessionId?: string;
  /** The YNAB account's id, never its name. */
  accountId?: string;
  provider?: string;
  durationMs?: number;
  error?: LoggedError;
  attrs?: LogAttrs;
}

const ID_FIELDS = [
  'traceId',
  'spanId',
  'parentSpanId',
  'jobId',
  'sessionId',
  'accountId',
] as const satisfies readonly (keyof LogRecord)[];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_ID = /^(?:[0-9a-f]{16}|[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A UUID, or lower-case hex of a span, trace or commit id's length: a value no person chose. Hex
 * with no letter in it is not taken for one: sixteen digits are also a card number.
 */
export function isMachineId(value: string): boolean {
  return UUID.test(value) || (HEX_ID.test(value) && /[a-f]/.test(value));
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
export function escapeControls(text: string): string {
  let out = '';
  for (const ch of text.replace(/\r\n/g, '\n')) {
    const code = ch.codePointAt(0) ?? 0;
    if (!isControlCodePoint(code)) out += ch;
    else if (code < 0x100) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return out;
}

const MAX_CAUSES = 3;
const ERRNO = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * The stack's frames only: its first lines repeat the name and the message. The message is stepped
 * over first, because one that quotes another error's stack has frames of its own, with text after.
 */
function framesOf({ stack = '', message }: Error): string | undefined {
  const from = stack.indexOf(message);
  const rest = from === -1 ? stack : stack.slice(from + message.length);
  const at = rest.search(/^\s+at /m);
  return at === -1 ? undefined : rest.slice(at);
}

function describeOne(thrown: unknown): LoggedCause {
  if (thrown instanceof Error) {
    const stack = framesOf(thrown);
    const errno = (thrown as { code?: unknown }).code;
    return {
      name: thrown.name,
      message: thrown.message,
      ...(typeof errno === 'string' && ERRNO.test(errno) ? { errno } : {}),
      ...(stack !== undefined ? { stack } : {}),
    };
  }
  if (typeof thrown === 'string') return { message: thrown };
  if (thrown === null || typeof thrown !== 'object') return { message: String(thrown) };
  return { message: Object.prototype.toString.call(thrown) }; // never the content
}

/**
 * A caught value as a record's `error`, not redacted yet: an Error's name, message, stack and up
 * to three causes, a primitive as text, and any other object only as its type, so a row handed in
 * by mistake is never serialized.
 */
export function describeThrown(thrown: unknown, code: ErrorCode): LoggedError {
  const causes: LoggedCause[] = [];
  let cause = thrown instanceof Error ? (thrown as { cause?: unknown }).cause : undefined;
  while (cause !== undefined && causes.length < MAX_CAUSES) {
    causes.push(describeOne(cause));
    cause = cause instanceof Error ? (cause as { cause?: unknown }).cause : undefined;
  }
  return { code, ...describeOne(thrown), ...(causes.length > 0 ? { causes } : {}) };
}

/**
 * What YNAB itself wrote after its status (`apiErrorMessage`, `src/ynab/ynab-client.ts`), up to an
 * error's frames. The screen shows it; it can name a payee or quote a row, so the log keeps the
 * status, and `ynab.call_failed` keeps YNAB's name for the refusal.
 */
const YNAB_DETAIL = /(YNAB API error \(\d{3}\)): [\s\S]*?(?=\n\s+at |$)/g;

/** An address's query. Hapoalim's holds the account number, and the library quotes the address. */
const URL_QUERY = /(https?:\/\/[^\s?#"']+[?#])[^\s"']+/g;

/**
 * What the scraper library sent and what the bank answered, which it quotes whole in the error of
 * an answer it could not parse (`lib/helpers/fetch.js`): the rows themselves, perhaps.
 */
const SCRAPER_BODY =
  /(fetch(?:Get|Post)WithinPage parse error: [\s\S]*?), (?:data|extraHeaders|result): [\s\S]*?(?=\n\s+at |$)/g;

/** This user's home folder, or '' where the system knows none (`homedir` throws then). */
function homeFolder(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

/**
 * `text` with the home folder's path as `~`. A login value can be a part of the user name in that
 * path: masked there, the path would show what is missing, and so the value (DECISIONS #173).
 */
export function shortenHome(text: string, home = homeFolder()): string {
  if (home.length < 2) return text; // none, or the root of the disk
  let out = text;
  for (const path of new Set([home, encodeURI(home)])) {
    out = out.split(path).reduce((done, rest) => done + (/^[\w.-]/.test(rest) ? path : '~') + rest);
  }
  return out;
}

/** A text as the log may hold it: redacted, and without what a bank or YNAB wrote about a row. */
export function redactForLog(text: string): string {
  return redact(
    shortenHome(text)
      .replace(YNAB_DETAIL, "$1: [YNAB's text left out]")
      .replace(SCRAPER_BODY, '$1 [request and answer left out]')
      .replace(URL_QUERY, '$1[left out]')
  );
}

/** An id as it is written: a machine id whole, unless all of it is a secret; else as text. */
function sealId(value: string, text: (value: string) => string): string {
  if (!isMachineId(value)) return text(value);
  const redacted = redact(value);
  return redacted === '[redacted]' ? redacted : value;
}

/** Hands out one record's length limit, text by text, in the order they are asked for. */
function textSealer(limit: number): (text: string) => string {
  let left = limit;
  return (text) => {
    const safe = escapeControls(redactForLog(text)); // redact before any cut
    if (safe.length <= left) {
      left -= safe.length;
      return safe;
    }
    const kept = safe.slice(0, left);
    const cut = safe.length - left;
    left = 0;
    return `${kept} … [cut ${cut} characters]`;
  };
}

function sealAttr(
  kind: AttrKind | undefined,
  value: unknown,
  text: (value: string) => string
): string | number | boolean | undefined {
  switch (kind) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'id':
      return typeof value === 'string' ? sealId(value, text) : undefined;
    case 'ids': {
      // A list as it is logged, the text made of it when the record is sealed again.
      const ids: unknown[] | undefined = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(' ')
          : undefined;
      return ids?.map((id) => sealId(String(id), text)).join(' ');
    }
    case 'text':
      return typeof value === 'string' ? text(value) : undefined;
    case undefined:
      return undefined; // not declared for this event
  }
}

function sealCause(cause: LoggedCause, text: (value: string) => string): LoggedCause {
  return {
    ...(cause.name !== undefined ? { name: text(cause.name) } : {}),
    message: text(cause.message),
    ...(cause.errno !== undefined ? { errno: text(cause.errno) } : {}),
    ...(cause.stack !== undefined ? { stack: text(cause.stack) } : {}),
  };
}

/** `record` made safe to write (see the module comment). */
export function sealRecord(
  record: Omit<LogRecord, 'attrs'> & { attrs?: UnsealedAttrs }
): LogRecord {
  return seal(record, textSealer(LOG_ENTRY_MAX_CHARS));
}

/** What `textSealer` leaves at the end of a text it cut. */
const CUT_NOTE = / … \[cut \d+ characters\]$/;

/**
 * A sealed record sealed again, for a secret that became known since, the start of one the cut
 * went through included. It is not cut again: a cut text is longer than the limit by its own note,
 * and a second cut would replace that note with one that counts only the note.
 */
export function resealRecord(record: LogRecord): LogRecord {
  return seal(record, (text) => {
    const safe = escapeControls(redactForLog(text));
    const note = CUT_NOTE.exec(safe);
    return note ? redactCutEnd(safe.slice(0, note.index)) + note[0] : safe;
  });
}

function seal(
  record: Omit<LogRecord, 'attrs'> & { attrs?: UnsealedAttrs },
  text: (value: string) => string
): LogRecord {
  const out: LogRecord = {
    v: LOG_RECORD_VERSION,
    ts: record.ts,
    level: record.level,
    event: record.event,
    msg: text(record.msg),
    service: record.service,
    bootId: record.bootId,
  };
  for (const field of ID_FIELDS) {
    const value = record[field];
    if (value !== undefined) out[field] = sealId(value, text);
  }
  if (record.provider !== undefined) out.provider = text(record.provider);
  if (record.durationMs !== undefined) out.durationMs = record.durationMs;
  if (record.error) {
    const { code, causes } = record.error;
    out.error = {
      code,
      ...sealCause(record.error, text),
      ...(causes ? { causes: causes.map((cause) => sealCause(cause, text)) } : {}),
    };
  }
  const declared = eventInfo(record.event)?.attrs ?? {};
  const attrs: LogAttrs = {};
  for (const [name, value] of Object.entries(record.attrs ?? {})) {
    const kind = Object.hasOwn(declared, name) ? declared[name] : undefined;
    const sealed = sealAttr(kind, value, text);
    if (sealed !== undefined) attrs[name] = sealed;
  }
  if (Object.keys(attrs).length > 0) out.attrs = attrs;
  return out;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCause = (value: unknown): value is Record<string, unknown> =>
  isObject(value) &&
  typeof value.message === 'string' &&
  ['name', 'errno', 'stack'].every((k) => value[k] === undefined || typeof value[k] === 'string');

/** The one form a record's time has. `Date.parse` alone lets a text in parentheses through. */
function isIsoTime(ts: string): boolean {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && new Date(ms).toISOString() === ts;
}

/**
 * A line read back as a record, or null for anything else: a line cut short by a crash, a line
 * from another program, a record of a newer format. The event need not be in the catalogue: an
 * older or newer build may have written it.
 */
export function parseLogRecord(line: string): LogRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== LOG_RECORD_VERSION) return null;
  const { ts, level, event, msg, service, bootId, error } = value;
  const strings = [ts, level, event, msg, service, bootId];
  if (!strings.every((s) => typeof s === 'string')) return null;
  if (!isIsoTime(ts as string)) return null;
  if (error !== undefined && !(isCause(error) && typeof error.code === 'string')) return null;
  const causes = error?.causes;
  if (causes !== undefined && !(Array.isArray(causes) && causes.every(isCause))) return null;
  if (value.attrs !== undefined && !isObject(value.attrs)) return null;
  if (!ID_FIELDS.every((id) => value[id] === undefined || typeof value[id] === 'string')) {
    return null;
  }
  return value as unknown as LogRecord;
}

function causeText(cause: LoggedCause): string {
  const name = cause.name !== undefined && cause.name !== '' ? `${cause.name}: ` : '';
  const errno = cause.errno !== undefined ? ` (${cause.errno})` : '';
  return `${name}${cause.message}${errno}${cause.stack !== undefined ? `\n${cause.stack}` : ''}`;
}

/** An error's text for a person: the error with its stack, then each cause. */
export function errorText(error: LoggedError): string {
  return [error, ...(error.causes ?? [])].map(causeText).join('\ncaused by: ');
}

/**
 * A record as text: `<time> <service>[ job=<id>] <level>[ <event>][ [<code>]]: <message>[: <error>]`,
 * any further line indented so it cannot pass for a record of its own. The old helper's records
 * carry no event name and no code, and a worker line says `stderr` where the level would be.
 * `ids` adds the other ids a reader can look up next: the trace (its first 8 characters are
 * enough), the session and the account.
 */
export function formatRecord(record: LogRecord, { ids = false } = {}): string {
  const id = (name: string, value: string | undefined): string =>
    value === undefined ? '' : ` ${name}=${value}`;
  const job =
    id('job', record.jobId) +
    (ids
      ? id('trace', record.traceId?.slice(0, 8)) +
        id('session', record.sessionId) +
        id('account', record.accountId)
      : '');
  const kind =
    record.event === 'worker.stderr'
      ? 'stderr'
      : record.event === 'log.message'
        ? record.level
        : `${record.level} ${record.event}`;
  // Another build may have written a list or an object, which text cannot always be made of.
  const attrs = Object.entries(record.attrs ?? {}).map(
    ([name, value]: [string, unknown]) =>
      `${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`
  );
  if (ids && record.durationMs !== undefined) attrs.push(`took=${record.durationMs}ms`);
  const { error } = record;
  const code = error && error.code !== 'UNCODED' ? ` [${error.code}]` : '';
  // A record with a code and no caught value repeats its message as the error's.
  const detail = error && error.message !== record.msg ? `: ${errorText(error)}` : '';
  const text = record.msg + (attrs.length > 0 ? ` (${attrs.join(', ')})` : '') + detail;
  const line = `${record.ts} ${record.service}${job} ${kind}${code}: ${text}`;
  return escapeControls(line).replace(/\n/g, '\n    ');
}
