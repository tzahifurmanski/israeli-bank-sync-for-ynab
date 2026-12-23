// @vitest-environment node
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOG_FILE_NAME } from '@sync/log-path';
import { logCapture } from '@/lib/test-support/log-capture';
import { previousServerRun } from './server-run';

describe('previousServerRun', () => {
  const log = logCapture();
  let earlier: string;
  beforeEach(async () => {
    earlier = await mkdtemp(path.join(os.tmpdir(), 'server-run-'));
    await log.start();
  });
  afterEach(async () => {
    await log.stop();
    await rm(earlier, { recursive: true, force: true });
  });

  it('knows of no run, and logs nothing, when there is no log yet', async () => {
    expect(await previousServerRun(path.join(earlier, 'missing'))).toBeNull();
    expect(await log.records()).toEqual([]);
  });

  it('logs that the log of earlier runs could not be read, and why', async () => {
    await mkdir(path.join(earlier, LOG_FILE_NAME)); // a folder where the file should be
    expect(await previousServerRun(earlier)).toBeNull();
    const records = await log.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'log.unreadable',
      error: { code: 'LOG_UNREADABLE' },
    });
    expect(records[0]?.error?.message).toContain('EISDIR');
  });
});
