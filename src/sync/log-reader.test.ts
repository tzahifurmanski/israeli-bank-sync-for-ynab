import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOG_FILE_NAME } from './log-path.js';
import { lastServerRun, logFilesNewestFirst, readLog, readLogFiles } from './log-reader.js';
import { logRecord } from './test-support/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'log-reader-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = (name: string, ...lines: unknown[]): Promise<void> =>
  writeFile(
    path.join(dir, name),
    lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join('')
  );

describe('logFilesNewestFirst', () => {
  it('orders the copies by number, not by name, and leaves every other file out', () => {
    const names = ['.2', '.10', '', '.1', '.bak', '.0', '.1.gz'].map((s) => LOG_FILE_NAME + s);
    expect(logFilesNewestFirst([...names, 'ynab.log', 'notes.txt'])).toEqual(
      ['', '.1', '.2', '.10'].map((s) => LOG_FILE_NAME + s)
    );
  });
});

describe('readLog', () => {
  it('joins the rotated files oldest first and counts the lines it cannot read', async () => {
    await write(`${LOG_FILE_NAME}.2`, logRecord({ msg: 'one' }));
    await write(`${LOG_FILE_NAME}.1`, logRecord({ msg: 'two' }), '{"v":1,"ts":"20');
    await write(LOG_FILE_NAME, '', logRecord({ msg: 'three' }), logRecord({ msg: 'four' }));
    const log = await readLog(dir);
    expect(log.records.map((r) => r.msg)).toEqual(['one', 'two', 'three', 'four']);
    expect(log).toMatchObject({ unreadable: 1, files: 3 });
  });

  it('is empty for a directory that does not exist yet', async () => {
    expect(await readLog(path.join(dir, 'none'))).toEqual({ records: [], unreadable: 0, files: 0 });
  });

  it('throws for a log it may not follow: an unreadable log is not an empty one', async () => {
    await write('elsewhere', logRecord());
    await symlink(path.join(dir, 'elsewhere'), path.join(dir, LOG_FILE_NAME));
    await expect(readLog(dir)).rejects.toThrow(/ELOOP/);
  });

  it('gives a file that rotates while it reads once', async () => {
    await write(LOG_FILE_NAME, logRecord({ msg: 'live' }));
    await write(`${LOG_FILE_NAME}.1`, logRecord({ msg: 'older' }));
    const seen: string[] = [];
    for await (const file of readLogFiles(dir)) {
      seen.push(...file.records.map((r) => r.msg));
      if (file.name === LOG_FILE_NAME) {
        await rename(path.join(dir, LOG_FILE_NAME), path.join(dir, `${LOG_FILE_NAME}.1`));
      }
    }
    expect(seen).toEqual(['live']);
  });
});

describe('lastServerRun', () => {
  const started = (bootId: string, pid: number, ts: string) =>
    logRecord({ event: 'server.started', bootId, ts, attrs: { pid } });

  it('finds the newest other run, when it was last heard of and that it never stopped', async () => {
    await write(
      LOG_FILE_NAME,
      started('aaaaaaaaaaaaaaaa', 71, '2026-12-21T08:00:00.000Z'),
      logRecord({ event: 'server.stopped', bootId: 'aaaaaaaaaaaaaaaa' }),
      started('bbbbbbbbbbbbbbbb', 72, '2026-12-22T08:00:00.000Z'),
      logRecord({ bootId: 'bbbbbbbbbbbbbbbb', ts: '2026-12-22T09:00:00.000Z' }),
      started('cccccccccccccccc', 73, '2026-12-22T10:00:00.000Z')
    );
    expect(await lastServerRun(dir, 'cccccccccccccccc')).toEqual({
      bootId: 'bbbbbbbbbbbbbbbb',
      pid: 72,
      lastSeen: '2026-12-22T09:00:00.000Z',
      stopped: false,
    });
  });

  it('sees a stop in a newer file than the start', async () => {
    await write(`${LOG_FILE_NAME}.1`, started('aaaaaaaaaaaaaaaa', 71, '2026-12-21T08:00:00.000Z'));
    await write(LOG_FILE_NAME, logRecord({ event: 'server.stopped', bootId: 'aaaaaaaaaaaaaaaa' }));
    expect(await lastServerRun(dir, 'own')).toMatchObject({ stopped: true });
  });

  it('is null when only this run is there', async () => {
    await write(LOG_FILE_NAME, started('aaaaaaaaaaaaaaaa', 71, '2026-12-21T08:00:00.000Z'));
    expect(await lastServerRun(dir, 'aaaaaaaaaaaaaaaa')).toBeNull();
  });
});
