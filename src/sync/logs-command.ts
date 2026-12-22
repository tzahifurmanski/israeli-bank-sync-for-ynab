/**
 * `npm run logs` (`scripts/logs.ts`): the app's records on disk, joined for a person or an agent
 * who has to explain what happened (DECISIONS #170). It reads the log (`./log-reader.ts`), the
 * timing reports and, for `session`, the counts of one session file. It writes nothing, contacts
 * nothing and prints no row: no payee, no amount.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ERROR_CODES, isErrorCode, type ErrorCode } from './error-codes.js';
import { LOG_DIR_RELATIVE } from './log-path.js';
import { readLog } from './log-reader.js';
import { escapeControls, formatRecord, type LogRecord } from './log-record.js';
import { describeError } from './redact.js';
import {
  CHECK_TIMINGS_SUBDIR,
  listRunFiles,
  mainCheckoutOf,
  readTimingReport,
} from './sync-timings-io.js';
import { formatSummary, summarizeReport, TIMINGS_DIR } from './sync-timings.js';
import type { SyncSession, SyncSessionCandidate } from './types.js';

export const LOGS_USAGE = `Usage: npm run logs -- <command> [--json]
  failures [n]      the last n warnings and errors (default 50), and what each code means
  recent [n]        the last n records of any kind (default 50)
  trace <id>        one operation, end to end: its records and the timings of its jobs
  job <id>          one sync or check job, with every record of its traces
  session <id>      one review session: its counts and its records
  run [id]          one server run, by its boot id (default: the newest)
An id may be cut to its first 8 characters or more, except a session's.
--json prints the matching records alone, one JSON object per line.
The record format, the codes and how to investigate: docs/reference/observability.md`;

const DEFAULT_COUNT = 50;
const MIN_ID_PREFIX = 8;

/** The ids the app gives its sessions (`web/src/lib/session-store.ts`): never a path. */
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;

export interface LogsIo {
  /** The project root: the folder that holds `data/`. */
  root: string;
  print: (line: string) => void;
}

/** What a command found: the records, and what a person is told beside them. */
interface Findings {
  records: LogRecord[];
  /** Printed before the records. */
  heading?: string[];
  /** Jobs whose timing report is shown. */
  jobIds?: Iterable<string>;
  /** Exit 0 although no record matches. */
  found?: boolean;
}

class UsageError extends Error {}

function countFrom(arg: string | undefined): number {
  if (arg === undefined) return DEFAULT_COUNT;
  if (!/^[1-9]\d{0,5}$/.test(arg)) throw new UsageError(`"${arg}" is not a count`);
  return Number(arg);
}

function idFrom(arg: string | undefined): string {
  if (arg === undefined || arg.length < MIN_ID_PREFIX) {
    throw new UsageError(`an id of at least ${MIN_ID_PREFIX} characters is needed`);
  }
  return arg.toLowerCase();
}

const idsOf = (records: LogRecord[], field: 'traceId' | 'jobId'): Set<string> =>
  new Set(records.flatMap((record) => record[field] ?? []));

/**
 * `matching` and everything that belongs to the same work: records of the jobs it names, and of
 * the traces it names. One step, so two jobs that one trace started do not pull in a third.
 */
function withRelated(all: LogRecord[], matching: LogRecord[]): Findings {
  const traces = idsOf(matching, 'traceId');
  const jobs = idsOf(matching, 'jobId');
  const own = new Set(matching);
  const records = all.filter(
    (record) =>
      own.has(record) ||
      (record.traceId !== undefined && traces.has(record.traceId)) ||
      (record.jobId !== undefined && jobs.has(record.jobId))
  );
  return { records, jobIds: jobs };
}

/** What a session file says without its rows: who, when, the state and the counts. */
async function sessionHeading(root: string, id: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(path.join(root, 'data', 'sessions', `${id}.json`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // Unvalidated: a damaged or older file must still tell what it can.
  let session: { [K in keyof SyncSession]?: unknown };
  try {
    session = JSON.parse(text) as typeof session;
  } catch {
    return [`Session ${id}: the file is there but is not valid JSON.`]; // the parser quotes content
  }
  const field = (name: keyof SyncSession): string => {
    const value = session[name];
    return typeof value === 'string' ? value : '(none)';
  };
  const counts = Object.entries((session.stats ?? {}) as Record<string, unknown>)
    .filter(([, value]) => typeof value === 'number')
    .map(([name, value]) => `${name} ${String(value)}`);
  const rowStates = (['newTransactions', 'pendingUpdates'] as const).map((list) => {
    const value = session[list];
    const rows = Array.isArray(value) ? (value as Partial<SyncSessionCandidate>[]) : [];
    const byState = new Map<string, number>();
    for (const row of rows) {
      const state = String(row.reviewStatus);
      byState.set(state, (byState.get(state) ?? 0) + 1);
    }
    const states = [...byState].map(([state, n]) => `${state} ${n}`).join(', ');
    return `  ${list}: ${rows.length}${states ? ` (${states})` : ''}`;
  });
  return [
    `Session ${id}: ${field('status')}`,
    `  provider ${field('provider')}, YNAB account ${field('ynabAccountId')}`,
    `  created ${field('createdAt')}, finished ${field('finishedAt')}`,
    `  counts at creation: ${counts.length > 0 ? counts.join(', ') : '(none)'}`,
    ...rowStates,
  ];
}

async function find(argv: string[], all: LogRecord[], root: string): Promise<Findings> {
  const [command, arg] = argv;
  switch (command) {
    case 'failures':
      return { records: all.filter((r) => r.level !== 'info').slice(-countFrom(arg)) };
    case 'recent':
      return { records: all.slice(-countFrom(arg)) };
    case 'trace': {
      const id = idFrom(arg);
      const own = new Set(all.filter((r) => r.traceId?.startsWith(id)));
      const jobs = idsOf([...own], 'jobId');
      const records = all.filter((r) => own.has(r) || (r.jobId !== undefined && jobs.has(r.jobId)));
      return { records, jobIds: jobs };
    }
    case 'job': {
      const id = idFrom(arg);
      const { records } = withRelated(
        all,
        all.filter((r) => r.jobId?.startsWith(id))
      );
      // A job's timing report outlives its records, so it is looked up by the id as given too.
      const jobIds = new Set([id, ...[...idsOf(records, 'jobId')].filter((j) => j.startsWith(id))]);
      return { records, jobIds };
    }
    case 'session': {
      if (arg === undefined || !SESSION_ID.test(arg))
        throw new UsageError('a session id is needed');
      const heading = await sessionHeading(root, arg);
      const matching = all.filter((r) => r.sessionId === arg);
      return {
        ...withRelated(all, matching),
        heading: heading ?? [`There is no session file ${arg}.`],
        found: heading !== null,
      };
    }
    case 'run': {
      const newest = all.filter((r) => r.event === 'server.started').at(-1)?.bootId;
      const id = arg === undefined ? newest : idFrom(arg);
      return { records: id === undefined ? [] : all.filter((r) => r.bootId.startsWith(id)) };
    }
    default:
      throw new UsageError(command === undefined ? 'a command is needed' : `unknown: ${command}`);
  }
}

/** The timing summary of each job in `ids` that has a report, syncs and checks alike. */
async function timingLines(root: string, ids: Iterable<string>): Promise<string[]> {
  const wanted = [...ids];
  const lines: string[] = [];
  const dir = path.join(root, ...TIMINGS_DIR);
  for (const folder of wanted.length > 0 ? [dir, path.join(dir, CHECK_TIMINGS_SUBDIR)] : []) {
    for (const name of await listRunFiles(folder)) {
      try {
        const report = await readTimingReport(path.join(folder, name));
        const { jobId } = report;
        if (!jobId || !wanted.some((id) => jobId.startsWith(id))) continue;
        lines.push(
          '',
          `Timings of job ${jobId} (${name}):`,
          formatSummary(summarizeReport(report))
        );
      } catch (error) {
        // Said, because it may be the very report that was asked for.
        lines.push('', `Could not read the timing report ${name}: ${describeError(error)}`);
      }
    }
  }
  return lines;
}

/** Each code among `records` once, with what it means and what to look at. */
function codeLines(records: LogRecord[]): string[] {
  const codes = new Set<ErrorCode>();
  for (const { error } of records) if (error && isErrorCode(error.code)) codes.add(error.code);
  if (codes.size === 0) return [];
  return [
    '',
    'Codes:',
    ...[...codes].flatMap((code) => {
      const { meaning, likelyCause, check } = ERROR_CODES[code];
      return [`  ${code}: ${meaning}`, `    Usual cause: ${likelyCause}`, `    Check: ${check}`];
    }),
  ];
}

/** Old text logs are not read; say they are there, so nobody takes them for missing. */
async function olderLogNote(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch((): string[] => []);
  return names.some((name) => /^[\w-]+\.log(\.\d+)?$/.test(name))
    ? [`Text logs from before the record format are in ${LOG_DIR_RELATIVE} too; read them as text.`]
    : [];
}

/** Run one command; returns the exit code: 0 found, 1 nothing found, 2 wrong use. */
export async function runLogsCommand(argv: string[], { root, print }: LogsIo): Promise<number> {
  const json = argv.includes('--json');
  const args = argv.filter((arg) => arg !== '--json');
  const dir = path.join(root, ...LOG_DIR_RELATIVE.split('/'));
  const log = await readLog(dir);
  let findings: Findings;
  try {
    findings = await find(args, log.records, root);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    print(`${error.message}\n\n${LOGS_USAGE}`);
    return 2;
  }
  const { records, heading = [], jobIds = [], found = false } = findings;
  if (json) {
    for (const record of records) print(JSON.stringify(record));
    return records.length > 0 ? 0 : 1;
  }

  const timings = await timingLines(root, jobIds);
  for (const line of heading) print(escapeControls(line));
  for (const record of records) print(formatRecord(record, { ids: true }));
  for (const line of [...timings, ...codeLines(records)]) print(escapeControls(line));

  const nothing = records.length === 0;
  if (nothing && found) print('The log has no record that names it.');
  if (nothing && !found) {
    print(`No matching records in ${dir} (${log.records.length} records read).`);
    for (const line of await olderLogNote(dir)) print(line);
    const main = mainCheckoutOf(dir);
    if (main !== undefined) {
      print(
        `This is a worktree; the app's log is under ${main}. ` +
          `Run the command from there, or set YNAB_SYNC_PROJECT_ROOT=${main}.`
      );
    }
  }
  if (log.unreadable > 0) print(`${log.unreadable} line(s) of the log could not be read.`);
  return nothing && !found && timings.length === 0 ? 1 : 0;
}
