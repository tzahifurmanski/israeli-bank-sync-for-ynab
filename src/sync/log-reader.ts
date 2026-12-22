/**
 * Reads the log back (DECISIONS #170): every record of `data/logs`, across the rotated files, for
 * `npm run logs` (`./logs-command.ts`) and for the server's check of how its last run ended. It
 * only reads. A line that is not a record (cut short by a crash, another format) is counted, never
 * fatal: a damaged log is still the best account there is.
 */
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { LOG_FILE_NAME } from './log-path.js';
import { parseLogRecord, type LogRecord } from './log-record.js';

export interface LogFileContent {
  name: string;
  records: LogRecord[];
  /** Lines that are not a record. */
  unreadable: number;
}

/** The log's files among `names`, newest first: the live one, then `.1`, `.2` … */
export function logFilesNewestFirst(names: readonly string[]): string[] {
  const age = (name: string): number | null => {
    if (name === LOG_FILE_NAME) return 0;
    if (!name.startsWith(`${LOG_FILE_NAME}.`)) return null;
    const suffix = name.slice(LOG_FILE_NAME.length + 1);
    return /^[1-9]\d{0,3}$/.test(suffix) ? Number(suffix) : null;
  };
  return names
    .map((name) => ({ name, age: age(name) }))
    .filter((file): file is { name: string; age: number } => file.age !== null)
    .sort((a, b) => a.age - b.age)
    .map((file) => file.name);
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * The log's files one at a time, newest first, each with its records in the order they were
 * written. Nothing when the directory does not exist yet. A file that rotates while this reads is
 * recognised by its inode and not given twice; one that is gone is passed over. Any other failure
 * to read throws: an unreadable log is not an empty one.
 */
export async function* readLogFiles(dir: string): AsyncGenerator<LogFileContent> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const seen = new Set<number>();
  for (const name of logFilesNewestFirst(names)) {
    let handle;
    try {
      handle = await open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    try {
      const { ino } = await handle.stat();
      if (seen.has(ino)) continue;
      seen.add(ino);
      const lines = (await handle.readFile('utf8')).split('\n').filter((line) => line !== '');
      const parsed = lines.map(parseLogRecord);
      const records = parsed.filter((record) => record !== null);
      yield { name, records, unreadable: lines.length - records.length };
    } finally {
      await handle.close();
    }
  }
}

/** The whole log, oldest record first. */
export async function readLog(dir: string): Promise<{
  records: LogRecord[];
  unreadable: number;
  files: number;
}> {
  const files: LogFileContent[] = [];
  for await (const file of readLogFiles(dir)) files.unshift(file);
  return {
    records: files.flatMap((file) => file.records),
    unreadable: files.reduce((sum, file) => sum + file.unreadable, 0),
    files: files.length,
  };
}

export interface ServerRun {
  bootId: string;
  pid: number | null;
  /** When its last record was written. */
  lastSeen: string;
  /** It wrote `server.stopped`. */
  stopped: boolean;
}

/**
 * The newest server run in the log other than `ownBootId`, or null when there is none. Reads back
 * only as far as that run's `server.started`.
 */
export async function lastServerRun(dir: string, ownBootId: string): Promise<ServerRun | null> {
  const lastSeen = new Map<string, string>();
  const stopped = new Set<string>();
  for await (const file of readLogFiles(dir)) {
    for (const record of [...file.records].reverse()) {
      const { bootId, event, ts, attrs } = record;
      if (bootId === ownBootId) continue;
      if (!lastSeen.has(bootId)) lastSeen.set(bootId, ts);
      if (event === 'server.stopped') stopped.add(bootId);
      if (event !== 'server.started') continue;
      return {
        bootId,
        pid: typeof attrs?.pid === 'number' ? attrs.pid : null,
        lastSeen: lastSeen.get(bootId) ?? ts,
        stopped: stopped.has(bootId),
      };
    }
  }
  return null;
}
