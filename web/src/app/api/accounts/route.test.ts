// @vitest-environment node
/**
 * Route tests for `POST /api/accounts`:
 * - origin guard, observeRoute, body parsing
 * - add, edit, remove, setLogin, removeLogin
 * - refused body, validator rejection, running job, broken file
 * - no log record carries a value from the file
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobKind } from '@/lib/sync-runner';
import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';

const mocks = vi.hoisted(() => ({
  root: '',
  runningJob: null as JobKind | null,
}));

vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('@/lib/sync-jobs', () => ({ runningJobKind: () => mocks.runningJob }));
vi.mock('@/lib/credentials', () => ({
  getLoadedLogins: () => null,
  getSavedOneZeroLogins: () => new Set<string>(),
}));

import { POST } from './route';

const log = logCapture();
let root: string;
let accountsFile: string;

const ID_1 = 'aa000001-0000-4000-8000-000000007101';
const ID_2 = 'aa000002-0000-4000-8000-000000007102';
const SECRET_CARD = '7101-9988-7766';
const SECRET_NAME = 'Alex Private Card';
const SECRET_ITEM = 'Alex-Secret-Item';
const SECRET_VAULT = 'AlexVault';

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    routeRequest('/api/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-accounts-route-'));
  mocks.root = root;
  mocks.runningJob = null;
  const configDir = path.join(root, 'config');
  mkdirSync(configDir, { recursive: true });
  accountsFile = path.join(configDir, 'accounts.json');
  await log.start();
});

afterEach(async () => {
  await log.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('POST /api/accounts', () => {
  it('enforces the same-origin guard', async () => {
    const res = await post(
      { action: 'remove', ynabAccountId: ID_1 },
      { 'sec-fetch-site': 'cross-site' }
    );
    expect(res.status).toBe(403);
  });

  it('returns 400 on malformed JSON or non-object body', async () => {
    const badJson = await post('{bad');
    expect(badJson.status).toBe(400);

    const arr = await post([1, 2]);
    expect(arr.status).toBe(400);
  });

  it('adds, edits, and removes a mapping, and sets/removes a login', async () => {
    const addRes = await post({
      action: 'add',
      mapping: {
        ynabAccountId: ID_1,
        ynabAccountName: SECRET_NAME,
        provider: 'max',
        providerAccountNumber: SECRET_CARD,
        itemName: SECRET_ITEM,
      },
    });
    expect(addRes.status).toBe(200);
    expect(await addRes.json()).toEqual({ ok: true, reloadNeeded: true });

    const editRes = await post({
      action: 'edit',
      ynabAccountId: ID_1,
      mapping: {
        ynabAccountId: ID_1,
        ynabAccountName: 'Updated Name',
        provider: 'max',
        itemName: SECRET_ITEM,
      },
    });
    expect(editRes.status).toBe(200);

    const loginRes = await post({
      action: 'setLogin',
      itemName: SECRET_ITEM,
      login: { vault: SECRET_VAULT },
    });
    expect(loginRes.status).toBe(200);
    expect(await loginRes.json()).toEqual({ ok: true, reloadNeeded: true });

    const addSecond = await post({
      action: 'add',
      mapping: { ynabAccountId: ID_2, ynabAccountName: 'Hapoalim', provider: 'hapoalim' },
    });
    expect(addSecond.status).toBe(200);

    const rmLogin = await post({ action: 'removeLogin', itemName: SECRET_ITEM });
    expect(rmLogin.status).toBe(200);

    const rmMapping = await post({ action: 'remove', ynabAccountId: ID_1 });
    expect(rmMapping.status).toBe(200);

    const saved = JSON.parse(readFileSync(accountsFile, 'utf8')) as {
      mappings: unknown[];
      logins?: unknown;
    };
    expect(saved.mappings).toEqual([
      { ynabAccountId: ID_2, ynabAccountName: 'Hapoalim', provider: 'hapoalim' },
    ]);
  });

  it('refuses a provider outside SYNC_PROVIDERS and leaves the file unchanged', async () => {
    writeFileSync(
      accountsFile,
      JSON.stringify({
        mappings: [{ ynabAccountId: ID_1, ynabAccountName: SECRET_NAME, provider: 'max' }],
      })
    );
    const before = readFileSync(accountsFile, 'utf8');

    const res = await post({
      action: 'add',
      mapping: { ynabAccountId: ID_2, ynabAccountName: 'Other', provider: 'leumi' },
    });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toMatch(
      /^config\/accounts\.json does not match .*\/mappings\/1\/provider: must be a provider the app syncs/
    );
    expect(error).not.toContain('leumi');
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it.each([
    [
      'an orphaned login',
      { action: 'remove', ynabAccountId: ID_1 },
      /\/logins \(entry 1\): matches no account/,
    ],
    [
      'one login name for two providers',
      {
        action: 'add',
        mapping: {
          ynabAccountId: 'aa000003-0000-4000-8000-000000007103',
          ynabAccountName: 'Three',
          provider: 'isracard',
          itemName: SECRET_ITEM,
        },
      },
      /\/mappings\/0\/itemName and \/mappings\/2\/itemName: .*two providers/,
    ],
    [
      'a field the provider does not have',
      {
        action: 'setLogin',
        itemName: SECRET_ITEM,
        login: { fields: { userCode: 'PrivateField' } },
      },
      /\/logins \(entry 1\)\/fields: names a field/,
    ],
    [
      'a OneZero token field',
      {
        action: 'setLogin',
        itemName: SECRET_ITEM,
        login: { fields: { otpLongTermToken: 'PrivateField' } },
      },
      /\/logins \(entry 1\)\/fields: .*otpLongTermToken/,
    ],
  ])('refuses %s without a value from the file', async (_what, body, words) => {
    writeFileSync(
      accountsFile,
      JSON.stringify({
        mappings: [
          {
            ynabAccountId: ID_1,
            ynabAccountName: SECRET_NAME,
            provider: 'max',
            itemName: SECRET_ITEM,
          },
          { ynabAccountId: ID_2, ynabAccountName: 'Other', provider: 'hapoalim' },
        ],
        logins: { [SECRET_ITEM]: { vault: SECRET_VAULT } },
      })
    );
    const before = readFileSync(accountsFile, 'utf8');

    const res = await post(body);

    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain('config/accounts.json');
    expect(error).toMatch(words);
    for (const value of [SECRET_ITEM, SECRET_VAULT, 'Hapoalim', 'PrivateField']) {
      expect(error).not.toContain(value);
    }
    expect(readFileSync(accountsFile, 'utf8')).toBe(before);
  });

  it('refuses while a sync or check job is running', async () => {
    mocks.runningJob = 'sync';
    const res = await post({
      action: 'add',
      mapping: { ynabAccountId: ID_1, ynabAccountName: SECRET_NAME, provider: 'max' },
    });
    expect(res.status).toBe(409);
  });

  it('writes no value from the file into any log record (success or refusal)', async () => {
    await post({
      action: 'add',
      mapping: {
        ynabAccountId: ID_1,
        ynabAccountName: SECRET_NAME,
        provider: 'max',
        providerAccountNumber: SECRET_CARD,
        itemName: SECRET_ITEM,
      },
    });
    await post({
      action: 'setLogin',
      itemName: SECRET_ITEM,
      login: { vault: SECRET_VAULT },
    });
    // Refusal: duplicate id
    await post({
      action: 'add',
      mapping: {
        ynabAccountId: ID_1,
        ynabAccountName: SECRET_NAME,
        provider: 'max',
      },
    });
    // Refusal: validator rejection on mapping
    await post({
      action: 'add',
      mapping: {
        ynabAccountId: 'bad-id-value',
        ynabAccountName: SECRET_NAME,
        provider: 'max',
      },
    });
    // Refusal: validator rejection on logins (keyed by SECRET_ITEM)
    await post({
      action: 'setLogin',
      itemName: SECRET_ITEM,
      login: { vault: 'A&B' },
    });
    // Refusal: credential plan rejection (unmapped SECRET_ITEM)
    await post({
      action: 'setLogin',
      itemName: 'Unmapped-Secret-Item',
      login: { vault: SECRET_VAULT },
    });

    const records = await log.records();
    expect(records.length).toBe(6);
    const serialized = JSON.stringify(records);
    for (const secret of [
      ID_1,
      SECRET_CARD,
      SECRET_NAME,
      SECRET_ITEM,
      SECRET_VAULT,
      'bad-id-value',
      'A&B',
      'Unmapped-Secret-Item',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it.each([
    ['an invalid mutation', { vault: 'Finance' }, { vault: 'A&B' }],
    ['an invalid existing file', { vault: 'A&B' }, { vault: 'Finance' }],
  ])('names a login by position in the answer to %s', async (_what, saved, sent) => {
    writeFileSync(
      accountsFile,
      JSON.stringify({
        mappings: [
          {
            ynabAccountId: ID_1,
            ynabAccountName: SECRET_NAME,
            provider: 'max',
            itemName: SECRET_ITEM,
          },
        ],
        logins: { [SECRET_ITEM]: saved },
      })
    );

    const res = await post({ action: 'setLogin', itemName: SECRET_ITEM, login: sent });

    const { error } = (await res.json()) as { error: string };
    expect(error).toContain('/logins/(entry 1)/vault');
    expect(error).not.toContain(SECRET_ITEM);
  });
});
