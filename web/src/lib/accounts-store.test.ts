// @vitest-environment node
/**
 * Real-filesystem tests for `mutateAccountsConfig` and `parseAccountsMutation`:
 * - add, edit, remove account mappings, and setLogin / removeLogin
 * - missing file created by the first add, never by edit/remove/login
 * - broken file never overwritten and refusal names `config/accounts.json`
 * - validator rejection refuses with the validator's message and leaves the file unchanged
 * - concurrent writes serialize under the lock without losing either
 * - refused while a sync or check job is running, leaving the file unchanged
 * - preserves extra mappings, `logins`, and key order
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobKind } from './sync-runner';

const mocks = vi.hoisted(() => ({
  root: '',
  runningJob: null as JobKind | null,
  credentialStatus: { status: 'ready', bankItemNames: ['Max', 'Hapoalim'] },
}));

vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('@/lib/sync-jobs', () => ({ runningJobKind: () => mocks.runningJob }));
vi.mock('@/lib/credentials', () => ({ getCredentialStatus: () => mocks.credentialStatus }));

import { loadSyncAccounts } from './accounts-config';
import { mutateAccountsConfig, parseAccountsMutation } from './accounts-store';
import { ApiError } from './api-errors';

let root: string;
let configDir: string;
let accountsFile: string;

const ID_1 = 'aa000001-0000-4000-8000-000000007101';
const ID_2 = 'aa000002-0000-4000-8000-000000007102';
const ID_3 = 'aa000003-0000-4000-8000-000000007103';

const MAPPING_1 = {
  ynabAccountId: ID_1,
  ynabAccountName: 'Max Alex',
  provider: 'max',
  providerAccountNumber: '7101',
  owner: 'Alex',
} as const;

const MAPPING_2 = {
  ynabAccountId: ID_2,
  ynabAccountName: 'Hapoalim Joint',
  provider: 'hapoalim',
  owner: 'Shared',
  kind: 'bank',
} as const;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-accounts-store-'));
  mocks.root = root;
  mocks.runningJob = null;
  mocks.credentialStatus = { status: 'ready', bankItemNames: ['Max', 'Hapoalim'] };
  configDir = path.join(root, 'config');
  accountsFile = path.join(configDir, 'accounts.json');
  mkdirSync(configDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const readJson = (): Record<string, unknown> =>
  JSON.parse(readFileSync(accountsFile, 'utf8')) as Record<string, unknown>;

const writeRaw = (content: unknown): void =>
  writeFileSync(
    accountsFile,
    typeof content === 'string' ? content : JSON.stringify(content, null, 2)
  );

describe('parseAccountsMutation', () => {
  it('refuses a missing or unknown action', () => {
    expect(() => parseAccountsMutation({})).toThrow(ApiError);
    expect(() => parseAccountsMutation({ action: 'replaceAll' })).toThrow(ApiError);
  });

  it('refuses a provider outside SYNC_PROVIDERS', () => {
    expect(() =>
      parseAccountsMutation({
        action: 'add',
        mapping: { ynabAccountId: ID_1, ynabAccountName: 'Leumi', provider: 'leumi' },
      })
    ).toThrow(ApiError);
  });

  it('refuses unknown fields on the body, mapping, or login', () => {
    expect(() =>
      parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1, extra: true })
    ).toThrow(ApiError);
    expect(() =>
      parseAccountsMutation({
        action: 'add',
        mapping: { ynabAccountId: ID_1, ynabAccountName: 'Max', provider: 'max', extra: 'x' },
      })
    ).toThrow(ApiError);
    expect(() =>
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Max',
        login: { vault: 'Finance', extra: 'x' },
      })
    ).toThrow(ApiError);
  });

  it('refuses prototype-polluting keys', () => {
    expect(() =>
      parseAccountsMutation({
        action: 'setLogin',
        itemName: '__proto__',
        login: { vault: 'Finance' },
      })
    ).toThrow(ApiError);
    expect(() =>
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Max',
        login: JSON.parse('{"fields":{"__proto__":"x"}}'),
      })
    ).toThrow(ApiError);
  });
});

describe('mutateAccountsConfig', () => {
  it('creates a missing config/accounts.json on the first add with 0600 permissions', async () => {
    expect(existsSync(accountsFile)).toBe(false);

    const res = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'add', mapping: MAPPING_1 })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: false });
    expect(existsSync(accountsFile)).toBe(true);
    expect(statSync(accountsFile).mode & 0o777).toBe(0o600);
    expect(readJson()).toEqual({ mappings: [MAPPING_1] });

    const loaded = await loadSyncAccounts();
    expect(loaded).toEqual({ ok: true, mappings: [MAPPING_1] });
  });

  it('reports reloadNeeded: true when the new mapping needs a login not yet loaded', async () => {
    const res = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'add',
        mapping: {
          ynabAccountId: ID_3,
          ynabAccountName: 'OneZero Sam',
          provider: 'oneZero',
          itemName: 'OneZero-Sam',
        },
      })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: true });
  });

  it('refuses edit, remove, setLogin, and removeLogin when config/accounts.json is missing', async () => {
    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({ action: 'edit', ynabAccountId: ID_1, mapping: MAPPING_1 })
      )
    ).rejects.toThrow(ApiError);
    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 }))
    ).rejects.toThrow(ApiError);
    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({ action: 'setLogin', itemName: 'Max', login: { vault: 'Finance' } })
      )
    ).rejects.toThrow(ApiError);
    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'removeLogin', itemName: 'Max' }))
    ).rejects.toThrow(ApiError);
    expect(existsSync(accountsFile)).toBe(false);
  });

  it('edits one mapping while preserving extra mappings, logins, budgetName, and key order', async () => {
    const initial = {
      $schema: './accounts.schema.json',
      budgetName: 'Family Budget',
      mappings: [MAPPING_1, MAPPING_2],
      logins: {
        Max: { vault: 'Finance', item: 'Max-Alex' },
        Hapoalim: { fields: { userCode: 'username' } },
      },
      extraNote: 'keep-me',
    };
    writeRaw(initial);

    const edited = { ...MAPPING_1, ynabAccountName: 'Max Updated', owner: 'Sam' };
    const res = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'edit', ynabAccountId: ID_1, mapping: edited })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: false });
    const after = readJson();
    expect(Object.keys(after)).toEqual([
      '$schema',
      'budgetName',
      'mappings',
      'logins',
      'extraNote',
    ]);
    expect(after).toEqual({
      ...initial,
      mappings: [edited, MAPPING_2],
    });
  });

  it('removes a mapping while leaving other mappings and logins intact', async () => {
    writeRaw({
      mappings: [MAPPING_1, MAPPING_2],
      logins: { Max: { vault: 'Finance' } },
    });

    const res = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: false });
    expect(readJson()).toEqual({
      mappings: [MAPPING_2],
      logins: { Max: { vault: 'Finance' } },
    });
  });

  it('sets and removes a logins entry and marks reloadNeeded: true', async () => {
    writeRaw({
      mappings: [MAPPING_1],
      logins: { Hapoalim: { vault: 'Finance' } },
    });

    const setRes = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Max',
        login: { vault: 'Finance', item: 'Max-Alex', fields: { username: 'user' } },
      })
    );
    expect(setRes).toEqual({ ok: true, reloadNeeded: true });
    expect(readJson()).toEqual({
      mappings: [MAPPING_1],
      logins: {
        Hapoalim: { vault: 'Finance' },
        Max: { vault: 'Finance', item: 'Max-Alex', fields: { username: 'user' } },
      },
    });

    const rmRes = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'removeLogin', itemName: 'Max' })
    );
    expect(rmRes).toEqual({ ok: true, reloadNeeded: true });
    expect(readJson()).toEqual({
      mappings: [MAPPING_1],
      logins: { Hapoalim: { vault: 'Finance' } },
    });
  });

  it('refuses a mapping the validator rejects with the validator message and leaves the file unchanged', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    const before = readFileSync(accountsFile, 'utf8');

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'add',
          mapping: { ynabAccountId: 'not-a-uuid', ynabAccountName: 'Bad', provider: 'max' },
        })
      )
    ).rejects.toThrow(/config\/accounts\.schema\.json.*\/mappings\/1\/ynabAccountId/);

    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('refuses removing the last mapping (minItems: 1) and leaves the file unchanged', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    const before = readFileSync(accountsFile, 'utf8');

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 }))
    ).rejects.toThrow(/config\/accounts\.schema\.json.*\/mappings/);

    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('never overwrites a broken config/accounts.json and names the file in the refusal', async () => {
    const broken = '{ "mappings": [';
    writeRaw(broken);

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_1 }))
    ).rejects.toThrow(/config\/accounts\.json/);

    expect(readFileSync(accountsFile, 'utf8')).toBe(broken);
  });

  it('refuses when a sync or check job is running and leaves the file unchanged', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    const before = readFileSync(accountsFile, 'utf8');

    mocks.runningJob = 'sync';
    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_2 }))
    ).rejects.toThrow(/sync is running/i);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);

    mocks.runningJob = 'check';
    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_2 }))
    ).rejects.toThrow(/balance check is running/i);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('refuses an ambiguous edit or remove when the file has duplicate ynabAccountId', async () => {
    writeRaw({ mappings: [MAPPING_1, { ...MAPPING_1, ynabAccountName: 'Dup' }] });

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({ action: 'edit', ynabAccountId: ID_1, mapping: MAPPING_1 })
      )
    ).rejects.toThrow(/Multiple account mappings/);
    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 }))
    ).rejects.toThrow(/Multiple account mappings/);
  });

  it('serializes two concurrent writes under the lock without losing either', async () => {
    writeRaw({ mappings: [MAPPING_1] });

    const [r1, r2] = await Promise.all([
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_2 })),
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'add',
          mapping: { ynabAccountId: ID_3, ynabAccountName: 'Isracard', provider: 'isracard' },
        })
      ),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    const after = readJson();
    expect(
      (after.mappings as Array<{ ynabAccountId: string }>).map((m) => m.ynabAccountId)
    ).toEqual([ID_1, ID_2, ID_3]);
  });
});
