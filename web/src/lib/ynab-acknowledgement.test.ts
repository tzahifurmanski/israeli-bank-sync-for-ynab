import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { logCapture } from '@/lib/test-support/log-capture';
import { YNAB_THIRD_PARTY_ACKNOWLEDGEMENT } from '@sync/product';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('./project-root', () => ({ getProjectRoot: () => current.root }));

import {
  ACKNOWLEDGEMENT_RELATIVE_PATH,
  ACKNOWLEDGEMENT_REQUIRED_MESSAGE,
  acknowledgementTextSha256,
  isYnabAcknowledged,
  recordYnabAcknowledgement,
  requireYnabAcknowledged,
} from './ynab-acknowledgement';
import { ApiError } from './api-errors';

function recordFile(): string {
  return path.join(current.root, ACKNOWLEDGEMENT_RELATIVE_PATH);
}

function writeRecord(value: unknown): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), typeof value === 'string' ? value : JSON.stringify(value));
}

beforeEach(() => {
  current.root = mkdtempSync(path.join(tmpdir(), 'ynab-ack-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(current.root, { recursive: true, force: true });
});

describe("YNAB's third-party notice, acknowledged once (DECISIONS #158)", () => {
  it('hashes the notice the app shows: SHA-256 of the exact text', () => {
    expect(acknowledgementTextSha256()).toBe(
      createHash('sha256').update(YNAB_THIRD_PARTY_ACKNOWLEDGEMENT, 'utf8').digest('hex')
    );
  });

  it('is not acknowledged with no file', () => {
    expect(isYnabAcknowledged()).toBe(false);
  });

  it('says when the record is there but cannot be read, and is quiet when it is not there', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(isYnabAcknowledged()).toBe(false);
    expect(error).not.toHaveBeenCalled();
    writeRecord('{nope');
    expect(isYnabAcknowledged()).toBe(false);
    expect(String(error.mock.calls[0]?.[0])).toContain('ynab-acknowledgement.json');
    error.mockRestore();
  });

  it('logs that record under its own code', async () => {
    const log = logCapture();
    await log.start();
    try {
      writeRecord('{nope');
      isYnabAcknowledged();
      expect(await log.records()).toMatchObject([
        {
          event: 'store.file_unusable',
          error: { code: 'STORE_FILE_UNUSABLE' },
          attrs: { file: 'data/ynab-acknowledgement.json', problem: 'unreadable' },
        },
      ]);
    } finally {
      await log.stop();
    }
  });

  it('records under data/ and then reads as acknowledged', async () => {
    const now = new Date('2026-12-19T10:00:00.000Z');
    const record = await recordYnabAcknowledgement(now);

    expect(record).toEqual({
      schemaVersion: 1,
      acknowledgedAt: '2026-12-19T10:00:00.000Z',
      textSha256: acknowledgementTextSha256(),
    });
    expect(JSON.parse(readFileSync(recordFile(), 'utf8'))).toEqual(record);
    expect(isYnabAcknowledged()).toBe(true);
  });

  it('asks again when the recorded text is not the one shown now (YNAB changed theirs)', () => {
    writeRecord({ schemaVersion: 1, acknowledgedAt: 'x', textSha256: 'a'.repeat(64) });
    expect(isYnabAcknowledged()).toBe(false);
  });

  it.each([
    ['not JSON', '{nope'],
    ['an array', '[]'],
    ['another schema version', { schemaVersion: 2, textSha256: '' }],
  ])('treats %s as not acknowledged, never throws', (_name, value) => {
    const forVersion =
      typeof value === 'object' && !Array.isArray(value)
        ? { ...value, textSha256: acknowledgementTextSha256() }
        : value;
    writeRecord(forVersion);
    expect(isYnabAcknowledged()).toBe(false);
  });

  it('takes a removed file into account at once: no cache', async () => {
    await recordYnabAcknowledgement();
    expect(isYnabAcknowledged()).toBe(true);
    rmSync(recordFile());
    expect(isYnabAcknowledged()).toBe(false);
  });

  it('demo mode is always acknowledged and never reads the file', () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    expect(isYnabAcknowledged()).toBe(true);
    expect(existsSync(recordFile())).toBe(false);
  });

  it('requireYnabAcknowledged throws a 428 with the fixed text until acknowledged, then passes', async () => {
    let caught: unknown;
    try {
      requireYnabAcknowledged();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: 428, message: ACKNOWLEDGEMENT_REQUIRED_MESSAGE });

    await recordYnabAcknowledgement();
    expect(() => requireYnabAcknowledged()).not.toThrow();
  });
});
