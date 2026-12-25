import { formatRecord, parseLogRecord, type LogRecord } from '../log-record.js';

/** The records of a log file's text, in order. Throws on a line that is not one. */
export function logRecordsOf(text: string): LogRecord[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const record = parseLogRecord(line);
      if (!record) throw new Error(`not a log record: ${line}`);
      return record;
    });
}

/**
 * A log file's text as a person reads it (`formatRecord`), for a test that asserts on what a
 * record says. A test about the file itself reads the raw text.
 */
export function readableLog(text: string): string {
  return logRecordsOf(text)
    .map((record) => `${formatRecord(record)}\n`)
    .join('');
}

/** One record of the log. */
export function logRecord(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    v: 1,
    ts: '2026-12-22T10:00:00.000Z',
    level: 'info',
    event: 'demo.started',
    msg: 'hello',
    service: 'server',
    bootId: '00f067aa0ba902b7',
    ...overrides,
  };
}

/** The record in a line of the worker's stderr (`workerRecordLine`), or null for a line of text. */
export function workerRecordOf(line: string): LogRecord | null {
  return line.startsWith('@log ') ? parseLogRecord(line.slice('@log '.length)) : null;
}
