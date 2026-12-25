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
import { loadConfiguredCredentials } from '@credentials/credential-load';
import { planCredentialSources, type PlannedLogin } from '@credentials/credential-plan';
import type { JobKind } from './sync-runner';

const mocks = vi.hoisted(() => ({
  root: '',
  runningJob: null as JobKind | null,
  logins: null as PlannedLogin[] | null,
  savedOneZero: null as Set<string> | null,
}));

vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('@/lib/sync-jobs', () => ({ runningJobKind: () => mocks.runningJob }));
vi.mock('@/lib/credentials', () => ({
  getLoadedLogins: () => mocks.logins,
  getSavedOneZeroLogins: () => mocks.savedOneZero,
  readSavedTokensOnNextLoad: () => {},
}));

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

/** What a credential load of this configuration would hold. */
const load = (config: Parameters<typeof planCredentialSources>[0]): void => {
  mocks.logins = planCredentialSources(config, {
    vault: 'YNAB-Automation',
    item: 'YNAB-Sync-Credentials',
  }).logins;
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-accounts-store-'));
  mocks.root = root;
  mocks.runningJob = null;
  load({ mappings: [{ provider: 'max' }, { provider: 'hapoalim' }] });
  mocks.savedOneZero = new Set();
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

  it('refuses a provider that is not a string', () => {
    expect(() =>
      parseAccountsMutation({
        action: 'add',
        mapping: { ynabAccountId: ID_1, ynabAccountName: 'Leumi', provider: 7 },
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
    load(initial);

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

  it('removes a mapping while leaving other mappings and remaining logins intact', async () => {
    const initial = {
      mappings: [MAPPING_1, MAPPING_2],
      logins: { Hapoalim: { vault: 'Finance' } },
    };
    writeRaw(initial);
    load(initial);

    const res = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: false });
    expect(readJson()).toEqual({
      mappings: [MAPPING_2],
      logins: { Hapoalim: { vault: 'Finance' } },
    });
  });

  it('refuses remove or edit that would orphan a logins entry, leaving the file unchanged', async () => {
    writeRaw({
      mappings: [MAPPING_1, MAPPING_2],
      logins: { Max: { vault: 'Finance' } },
    });
    const before = readFileSync(accountsFile, 'utf8');

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 }))
    ).rejects.toThrow(/matches no account/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'edit',
          ynabAccountId: ID_1,
          mapping: { ...MAPPING_1, itemName: 'Max-New' },
        })
      )
    ).rejects.toThrow(/matches no account/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('refuses setLogin for an unmapped itemName or invalid provider field, and refuses two providers sharing one itemName', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    const before = readFileSync(accountsFile, 'utf8');

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'setLogin',
          itemName: 'Unmapped',
          login: { vault: 'Finance' },
        })
      )
    ).rejects.toThrow(/matches no account/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'setLogin',
          itemName: 'Max',
          login: { fields: { userCode: 'u' } },
        })
      )
    ).rejects.toThrow(/names a field that its account's provider does not have/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'add',
          mapping: {
            ynabAccountId: ID_2,
            ynabAccountName: 'OneZero',
            provider: 'oneZero',
            itemName: 'Max',
          },
        })
      )
    ).rejects.toThrow(/used by two providers/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('preserves unknown keys on an edited mapping while removing omitted known fields', async () => {
    const withNote = {
      ynabAccountId: ID_1,
      ynabAccountName: 'Max Alex',
      provider: 'max',
      note: 'hand-edited note',
      providerAccountNumber: '7101',
    };
    writeRaw({ mappings: [withNote] });

    const res = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'edit',
        ynabAccountId: ID_1,
        mapping: {
          ynabAccountId: ID_1,
          ynabAccountName: 'Max Renamed',
          provider: 'max',
        },
      })
    );

    expect(res).toEqual({ ok: true, reloadNeeded: false });
    const saved = (readJson().mappings as Array<Record<string, unknown>>)[0] ?? {};
    expect(Object.keys(saved)).toEqual(['ynabAccountId', 'ynabAccountName', 'provider', 'note']);
    expect(saved).toEqual({
      ynabAccountId: ID_1,
      ynabAccountName: 'Max Renamed',
      provider: 'max',
      note: 'hand-edited note',
    });
  });

  it('reports reloadNeeded: true when edit changes the mapping provider or resolved itemName', async () => {
    load({ mappings: [{ provider: 'hapoalim', itemName: 'Alex' }] });
    writeRaw({
      mappings: [
        {
          ynabAccountId: ID_1,
          ynabAccountName: 'Alex Bank',
          provider: 'hapoalim',
          itemName: 'Alex',
        },
      ],
    });

    const providerChanged = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'edit',
        ynabAccountId: ID_1,
        mapping: {
          ynabAccountId: ID_1,
          ynabAccountName: 'Alex Card',
          provider: 'max',
          itemName: 'Alex',
        },
      })
    );
    expect(providerChanged).toEqual({ ok: true, reloadNeeded: true });

    const itemChanged = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'edit',
        ynabAccountId: ID_1,
        mapping: {
          ynabAccountId: ID_1,
          ynabAccountName: 'Alex Card',
          provider: 'max',
          itemName: 'Max-2',
        },
      })
    );
    expect(itemChanged).toEqual({ ok: true, reloadNeeded: true });
  });

  it('refuses if a job starts between the initial check and the write', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    const before = readFileSync(accountsFile, 'utf8');

    // First call (initial check) returns null; second call (pre-write check) returns 'sync'.
    let calls = 0;
    const orig = mocks.runningJob;
    Object.defineProperty(mocks, 'runningJob', {
      configurable: true,
      get: () => (++calls === 1 ? null : 'sync'),
    });
    try {
      await expect(
        mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_2 }))
      ).rejects.toThrow(/sync is running/i);
      expect(readFileSync(accountsFile, 'utf8')).toBe(before);
    } finally {
      Object.defineProperty(mocks, 'runningJob', {
        configurable: true,
        writable: true,
        value: orig,
      });
    }
  });

  it('sets and removes a logins entry, asking for a reload only while the load differs', async () => {
    const initial = {
      mappings: [MAPPING_1, MAPPING_2],
      logins: { Hapoalim: { vault: 'Finance' } },
    };
    writeRaw(initial);
    load(initial);

    const setRes = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Max',
        login: { vault: 'Finance', item: 'Max-Alex', fields: { username: 'user' } },
      })
    );
    expect(setRes).toEqual({ ok: true, reloadNeeded: true });
    expect(readJson()).toEqual({
      mappings: [MAPPING_1, MAPPING_2],
      logins: {
        Hapoalim: { vault: 'Finance' },
        Max: { vault: 'Finance', item: 'Max-Alex', fields: { username: 'user' } },
      },
    });

    const rmRes = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'removeLogin', itemName: 'Max' })
    );
    // Back to exactly what the credentials were loaded from.
    expect(rmRes).toEqual({ ok: true, reloadNeeded: false });
    expect(readJson()).toEqual({
      mappings: [MAPPING_1, MAPPING_2],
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

  it('asks for a reload when a removed login name comes back with another provider', async () => {
    writeRaw({ mappings: [MAPPING_1, MAPPING_2] });

    const removed = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'remove', ynabAccountId: ID_1 })
    );
    expect(removed).toEqual({ ok: true, reloadNeeded: false });

    const added = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'add',
        mapping: {
          ynabAccountId: ID_3,
          ynabAccountName: 'Card',
          provider: 'isracard',
          itemName: 'Max',
        },
      })
    );
    expect(added).toEqual({ ok: true, reloadNeeded: true });
  });

  it('keeps asking for a reload after a login source changed, until it is loaded', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    await mutateAccountsConfig(
      parseAccountsMutation({ action: 'setLogin', itemName: 'Max', login: { vault: 'Finance' } })
    );

    const edit = parseAccountsMutation({
      action: 'edit',
      ynabAccountId: ID_1,
      mapping: { ...MAPPING_1, owner: 'Sam' },
    });
    expect(await mutateAccountsConfig(edit)).toEqual({ ok: true, reloadNeeded: true });

    load({ mappings: [{ provider: 'max' }], logins: { Max: { vault: 'Finance' } } });
    expect(await mutateAccountsConfig(edit)).toEqual({ ok: true, reloadNeeded: false });
  });

  it('asks for a reload while the credentials are not loaded', async () => {
    mocks.logins = null;
    const res = await mutateAccountsConfig(
      parseAccountsMutation({ action: 'add', mapping: MAPPING_1 })
    );
    expect(res).toEqual({ ok: true, reloadNeeded: true });
  });

  const ONEZERO = {
    ynabAccountId: ID_3,
    ynabAccountName: 'OneZero Sam',
    provider: 'oneZero',
    itemName: 'Sam-Login',
  };
  const repoint = () =>
    mutateAccountsConfig(
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Sam-Login',
        login: { item: 'Another-Item' },
      })
    );

  it('refuses a new source for a OneZero login that has a saved token', async () => {
    writeRaw({ mappings: [ONEZERO] });
    const before = readFileSync(accountsFile, 'utf8');
    mocks.savedOneZero = new Set(['Sam-Login']);

    await expect(repoint()).rejects.toThrow(/new "itemName"/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('refuses removing the source of a OneZero login that has a saved token', async () => {
    writeRaw({ mappings: [ONEZERO], logins: { 'Sam-Login': { item: 'Another-Item' } } });
    const before = readFileSync(accountsFile, 'utf8');
    mocks.savedOneZero = new Set(['Sam-Login']);

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'removeLogin', itemName: 'Sam-Login' }))
    ).rejects.toThrow(/new "itemName"/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('accepts a source that resolves to the same references, saved token or not', async () => {
    writeRaw({ mappings: [ONEZERO] });
    mocks.savedOneZero = new Set(['Sam-Login']);

    const res = await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'setLogin',
        itemName: 'Sam-Login',
        login: { item: 'Sam-Login' },
      })
    );
    expect(res.ok).toBe(true);
  });

  it('refuses a new OneZero source while the saved tokens have not been read', async () => {
    writeRaw({ mappings: [ONEZERO] });
    const before = readFileSync(accountsFile, 'utf8');
    mocks.savedOneZero = null;

    await expect(repoint()).rejects.toThrow(/Reload the credentials/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('sets a OneZero source when no token is saved for that login', async () => {
    writeRaw({ mappings: [ONEZERO] });
    await expect(repoint()).resolves.toEqual({ ok: true, reloadNeeded: true });
  });

  it('keeps an own "__proto__" key on an edited mapping and at the top level', async () => {
    writeRaw(
      `{"__proto__":{"a":1},"mappings":[{"ynabAccountId":"${ID_1}","ynabAccountName":"Max",` +
        `"provider":"max","__proto__":{"b":2}}],"logins":{"Max":{"vault":"Finance"}}}`
    );

    await mutateAccountsConfig(
      parseAccountsMutation({ action: 'edit', ynabAccountId: ID_1, mapping: MAPPING_1 })
    );
    await mutateAccountsConfig(parseAccountsMutation({ action: 'removeLogin', itemName: 'Max' }));

    const text = readFileSync(accountsFile, 'utf8');
    expect(text.match(/"__proto__"/g)).toHaveLength(2);
    expect(text).not.toContain('logins');
  });

  it('never hands a saved OneZero token to another source across several writes', async () => {
    const household = { ...ONEZERO, itemName: 'Household' };
    const initial = { mappings: [household], logins: { Household: { item: 'Another-Item' } } };
    writeRaw(initial);
    load(initial);
    mocks.savedOneZero = new Set(['Household']);
    const editProvider = (provider: string) =>
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'edit',
          ynabAccountId: ID_3,
          mapping: { ...household, provider },
        })
      );

    await editProvider('max');
    await mutateAccountsConfig(
      parseAccountsMutation({ action: 'removeLogin', itemName: 'Household' })
    );
    const before = readFileSync(accountsFile, 'utf8');
    await expect(editProvider('oneZero')).rejects.toThrow(/\/mappings: .*new "itemName"/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);

    // After a reload nothing loaded is OneZero, so the saved tokens are not read.
    load({ mappings: [{ provider: 'max', itemName: 'Household' }] });
    mocks.savedOneZero = null;
    await expect(editProvider('oneZero')).rejects.toThrow(/Reload the credentials/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('adds a removed OneZero mapping back from the source it is still loaded from', async () => {
    writeRaw({ mappings: [MAPPING_1] });
    load({ mappings: [MAPPING_1, ONEZERO] });
    mocks.savedOneZero = new Set(['Sam-Login']);

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: ONEZERO }))
    ).resolves.toEqual({ ok: true, reloadNeeded: false });
  });

  it('refuses adding a removed OneZero mapping back under its saved token from another source', async () => {
    const initial = {
      mappings: [MAPPING_1, ONEZERO],
      logins: { 'Sam-Login': { item: 'Another-Item' } },
    };
    writeRaw({ mappings: [MAPPING_1] });
    load(initial);
    mocks.savedOneZero = new Set(['Sam-Login']);

    await expect(
      mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: ONEZERO }))
    ).rejects.toThrow(/new "itemName"/);
  });

  it('never overwrites a file whose credential plan already fails, even to repair it', async () => {
    writeRaw({ mappings: [MAPPING_1], logins: { 'Gone-Login': { vault: 'Finance' } } });
    const before = readFileSync(accountsFile, 'utf8');

    const refused = mutateAccountsConfig(
      parseAccountsMutation({ action: 'removeLogin', itemName: 'Gone-Login' })
    );

    await expect(refused).rejects.toMatchObject({ status: 409 });
    await expect(refused).rejects.toThrow(/config\/accounts\.json: \/logins \(entry 1\)/);
    await expect(refused).rejects.not.toThrow(/Gone-Login/);
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  const rawLogins = (logins: string): string =>
    `{"mappings":[${JSON.stringify(MAPPING_1)},` +
    `${JSON.stringify({ ...MAPPING_2, itemName: '1234' })}],"logins":${logins}}`;

  it.each([
    ['a whole-number name after another', '{"Max":{"vault":"A"},"1234":{"vault":"B"}}'],
    ['a repeated name', '{"Max":{"vault":"A"},"Max":{"vault":"B"}}'],
  ])('refuses a file with %s, which a save would reorder or drop', async (_what, logins) => {
    writeRaw(rawLogins(logins));
    const before = readFileSync(accountsFile, 'utf8');

    await expect(
      mutateAccountsConfig(
        parseAccountsMutation({
          action: 'edit',
          ynabAccountId: ID_1,
          mapping: { ...MAPPING_1, owner: 'Sam' },
        })
      )
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('by hand') as unknown,
    });
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it.each(['12345678901234567891', '1e400', '0.12345678901234567891'])(
    'refuses a file holding %s, a number a save would change',
    async (number) => {
      writeRaw(`{"iban":${number},"mappings":[${JSON.stringify(MAPPING_1)}]}`);
      const before = readFileSync(accountsFile, 'utf8');

      await expect(
        mutateAccountsConfig(parseAccountsMutation({ action: 'add', mapping: MAPPING_2 }))
      ).rejects.toMatchObject({ status: 409 });
      expect(readFileSync(accountsFile, 'utf8')).toBe(before);
    }
  );

  it('edits a file whose whole-number names come first, escapes, numbers and spacing included', async () => {
    writeRaw(
      `{ "note" : [1.50, -2e1, 0, 0.0, -0.050, 1200, 1E+3, true, null, "\\u0041\\/ \\"x\\" 7"],\n\t` +
        rawLogins('{"1234":{"vault":"B"},"Max":{"vault":"A"}}').slice(1)
    );

    await mutateAccountsConfig(
      parseAccountsMutation({
        action: 'edit',
        ynabAccountId: ID_1,
        mapping: { ...MAPPING_1, owner: 'Sam' },
      })
    );

    expect(readFileSync(accountsFile, 'utf8').replace(/\s/g, '')).toContain(
      '"logins":{"1234":{"vault":"B"},"Max":{"vault":"A"}}'
    );
  });

  it.each(['constructor', 'toString', '__proto__', 'prototype'])(
    'refuses the reserved login name %s on a mapping or a login',
    (name) => {
      expect(() =>
        parseAccountsMutation({ action: 'add', mapping: { ...MAPPING_1, itemName: name } })
      ).toThrow(ApiError);
      expect(() =>
        parseAccountsMutation({
          action: 'edit',
          ynabAccountId: ID_1,
          mapping: { ...MAPPING_1, itemName: name },
        })
      ).toThrow(ApiError);
      expect(() =>
        parseAccountsMutation({ action: 'setLogin', itemName: name, login: {} })
      ).toThrow(ApiError);
    }
  );

  it('writes a file the credential load reads, with stubbed values', async () => {
    await mutateAccountsConfig(
      parseAccountsMutation({ action: 'add', mapping: { ...MAPPING_1, itemName: 'Max-Alex' } })
    );
    const { bundle } = await loadConfiguredCredentials(configDir, {
      // `op inject` answers its template with each reference replaced by a value.
      exec: (_file, _args, input) => String(input).replace(/\{\{ op:[^}]*\}\}/g, 'stub-value'),
    });
    expect(Object.keys(bundle.banks)).toEqual(['Max-Alex']);
  });
});
