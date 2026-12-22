/**
 * The app's log written to a temporary directory for one test, with the terminal kept quiet:
 * `beforeEach(() => log.start()); afterEach(() => log.stop());`, then `await log.records()`.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { configureLogFile, flushLogFile } from '@sync/log-file';
import { LOG_FILE_NAME } from '@sync/log-path';
import type { LogRecord } from '@sync/log-record';
import { logRecordsOf } from '@sync/test-support';

export function logCapture() {
  let dir = '';
  const text = async (): Promise<string> => {
    await flushLogFile();
    return readFile(path.join(dir, LOG_FILE_NAME), 'utf-8').catch(() => '');
  };
  return {
    async start(): Promise<void> {
      dir = await mkdtemp(path.join(os.tmpdir(), 'ynab-web-log-'));
      configureLogFile({ dir });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    },
    async stop(): Promise<void> {
      await flushLogFile();
      configureLogFile(null);
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    },
    /** The file as it is on disk. */
    text,
    records: async (): Promise<LogRecord[]> => logRecordsOf(await text()),
  };
}
