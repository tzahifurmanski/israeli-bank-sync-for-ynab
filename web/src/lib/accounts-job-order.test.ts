// @vitest-environment node
/**
 * A job that reserves its slot while `POST /api/accounts` is between its last job check and the
 * rename must not read the old mappings (DECISIONS #1082): the real job registry, the real
 * account store, and an atomic write held before it touches the disk. No worker is spawned: the
 * credentials are not loaded, so a job that finds its account stops at `auth`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  root: '',
  paused: () => {},
  gate: Promise.resolve(),
}));

vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('./project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('./ynab-acknowledgement', () => ({ requireYnabAcknowledged: () => {} }));
vi.mock('@sync/write-json-atomic', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sync/write-json-atomic')>();
  return {
    writeJsonAtomic: async (file: string, value: unknown) => {
      mocks.paused();
      await mocks.gate;
      await real.writeJsonAtomic(file, value);
    },
  };
});

import { mutateAccountsConfig, parseAccountsMutation } from './accounts-store';
import { getJob, startSyncJob } from './sync-jobs';

const ID_1 = 'aa000001-0000-4000-8000-000000007101';
const ID_2 = 'aa000002-0000-4000-8000-000000007102';

beforeEach(() => {
  mocks.root = mkdtempSync(path.join(tmpdir(), 'ibs-accounts-order-'));
  mkdirSync(path.join(mocks.root, 'config'));
  writeFileSync(
    path.join(mocks.root, 'config', 'accounts.json'),
    JSON.stringify({
      mappings: [{ ynabAccountId: ID_1, ynabAccountName: 'Max Alex', provider: 'max' }],
    })
  );
});

afterEach(() => {
  rmSync(mocks.root, { recursive: true, force: true });
});

describe('a job started during an account mapping write', () => {
  it.each(['sync', 'check'] as const)('a %s reads the new mappings', async (kind) => {
    let release!: () => void;
    mocks.gate = new Promise<void>((resolve) => (release = resolve));
    const paused = new Promise<void>((resolve) => (mocks.paused = resolve));

    const write = mutateAccountsConfig(
      parseAccountsMutation({
        action: 'add',
        mapping: { ynabAccountId: ID_2, ynabAccountName: 'Hapoalim', provider: 'hapoalim' },
      })
    );
    await paused;

    let settled = false;
    const start = startSyncJob([ID_2], { kind }).finally(() => (settled = true));
    // Long enough for a start that does not wait to read the old file and finish.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);

    release();
    await write;
    const { jobId } = await start;
    // `auth`, not `config`: the job found the account the write added.
    expect(getJob(jobId)?.error?.type).toBe('auth');
  });
});
