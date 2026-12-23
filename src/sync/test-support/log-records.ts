import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configureLogFile, flushLogFile } from '../log-file.js';
import { LOG_FILE_NAME } from '../log-path.js';
import type { LogRecord } from '../log-record.js';
import { logRecordsOf } from './log-text.js';

/**
 * The records the server's log gets while `run` runs, from a log file of its own in a temporary
 * directory. What is printed meanwhile still reaches the console: silence that in the test.
 */
export async function recordsLoggedBy(run: () => unknown): Promise<LogRecord[]> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ibs-log-records-'));
  try {
    configureLogFile({ dir });
    await run();
    await flushLogFile();
    return logRecordsOf(await readFile(path.join(dir, LOG_FILE_NAME), 'utf-8').catch(() => ''));
  } finally {
    configureLogFile(null);
    await rm(dir, { recursive: true, force: true });
  }
}
