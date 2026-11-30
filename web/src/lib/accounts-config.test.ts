// @vitest-environment node
/**
 * Real-filesystem tests for `loadAccountsConfig`/`loadSyncAccounts`: the live
 * `config/accounts.json` is the only source, judged by the shared validator
 * (`@sync/config-files`, DECISIONS #122). Uses a real `mkdtempSync` root (via the
 * `@/lib/project-root` seam) and never mocks `node:fs`.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CONFIG_GUIDANCE } from '@sync/config-files';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { loadAccountsConfig, loadSyncAccounts } from './accounts-config';

let root: string;
let configDir: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-accounts-'));
  current.root = root;
  configDir = path.join(root, 'config');
  mkdirSync(configDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ID = 'aa000001-0000-4000-8000-000000000001';
const MAX = { ynabAccountId: ID, ynabAccountName: 'Max', provider: 'max' };
/** A value no message may repeat: shaped like a card number. */
const SECRET = '4580-7101-2222-3333';

const writeAccounts = (content: unknown): void =>
  writeFileSync(
    path.join(configDir, 'accounts.json'),
    typeof content === 'string' ? content : JSON.stringify(content)
  );

const MISSING = {
  file: 'config/accounts.json',
  status: 'missing',
  advice: CONFIG_GUIDANCE.accounts.missing,
};

describe('loadAccountsConfig', () => {
  it('reads accounts.json when present, returning its mappings, budgetName and an ok status', async () => {
    writeAccounts({ budgetName: 'Family Budget', mappings: [MAX] });

    const result = await loadAccountsConfig();

    expect(result).toEqual({
      budgetName: 'Family Budget',
      mappings: [MAX],
      status: { file: 'config/accounts.json', status: 'ok' },
    });
  });

  it('returns an empty config, status missing, when accounts.json is missing — the example seed is never the real config', async () => {
    writeFileSync(
      path.join(configDir, 'accounts.example.json'),
      JSON.stringify({ budgetName: 'Example Budget', mappings: [MAX] })
    );

    const result = await loadAccountsConfig();

    expect(result).toEqual({ mappings: [], budgetName: 'YNAB', status: MISSING });
  });

  it('returns an empty config, status missing, when no example exists either', async () => {
    expect(await loadAccountsConfig()).toEqual({
      mappings: [],
      budgetName: 'YNAB',
      status: MISSING,
    });
  });

  it('an unparseable file: an empty config, status invalid with WHERE it breaks — never its text, never a throw', async () => {
    writeAccounts(`{ "budgetName": "Family", ${SECRET} }`);

    const result = await loadAccountsConfig();

    expect(result).toEqual({
      mappings: [],
      budgetName: 'YNAB',
      status: {
        file: 'config/accounts.json',
        status: 'invalid',
        reason: 'is not valid JSON at line 1, column 27: expected double-quoted property name',
        advice: CONFIG_GUIDANCE.accounts.fix,
      },
    });
    expect(JSON.stringify(result)).not.toContain('7101');
    expect(JSON.stringify(result)).not.toContain('Family'); // nothing is read from a broken file
  });

  it('a file against its schema: invalid, by path, and none of its mappings is used', async () => {
    writeAccounts({ budgetName: 'Family', mappings: [MAX, { ...MAX, provider: SECRET }] });

    const result = await loadAccountsConfig();

    expect(result.mappings).toEqual([]);
    expect(result.status).toEqual({
      file: 'config/accounts.json',
      status: 'invalid',
      reason:
        'does not match config/accounts.schema.json at /mappings/1/provider: must be a provider ' +
        'the app syncs (hapoalim, oneZero, max, visaCal, isracard or amex): the app cannot sync ' +
        'another bank or card, so remove the account or change its provider',
      advice: CONFIG_GUIDANCE.accounts.fix,
    });
  });

  it('a key the schema does not know is a warning: the file still loads', async () => {
    writeAccounts({ mappings: [{ ...MAX, note: 'mine' }] });

    const result = await loadAccountsConfig();

    expect(result.mappings).toHaveLength(1);
    expect(result.status).toEqual({
      file: 'config/accounts.json',
      status: 'ok',
      warnings: ['/mappings/0: unknown key "note"'],
    });
  });

  it("defaults budgetName to 'YNAB' when the file omits it", async () => {
    writeAccounts({ mappings: [MAX] });

    expect((await loadAccountsConfig()).budgetName).toBe('YNAB');
  });
});

describe('loadSyncAccounts', () => {
  it('returns { ok: true, mappings } with itemName + providerAccountNumber from the real accounts.json', async () => {
    const mapping = {
      ynabAccountId: ID,
      ynabAccountName: 'Isracard - 7105  (A)',
      provider: 'isracard',
      itemName: 'Isracard-Sam',
      providerAccountNumber: '7105',
    };
    writeAccounts({ budgetName: 'Family Budget', mappings: [mapping] });

    expect(await loadSyncAccounts()).toEqual({ ok: true, mappings: [mapping] });
  });

  it('is { ok: false, reason: "missing" } when accounts.json is absent — even when the example exists (a real sync must never run the seed)', async () => {
    writeFileSync(
      path.join(configDir, 'accounts.example.json'),
      JSON.stringify({ mappings: [MAX] })
    );

    expect(await loadSyncAccounts()).toEqual({
      ok: false,
      reason: 'missing',
      message:
        'config/accounts.json is missing. No accounts are set up. Copy ' +
        'config/accounts.example.json to config/accounts.json and fill in your YNAB account ids.',
    });
  });

  it('is { ok: false, reason: "invalid" } with the file, the place and the fix when accounts.json is unparseable', async () => {
    writeAccounts('{ this is not json');

    expect(await loadSyncAccounts()).toEqual({
      ok: false,
      reason: 'invalid',
      message:
        'config/accounts.json is not valid JSON at line 1, column 3: expected property name ' +
        `or '}'. ${CONFIG_GUIDANCE.accounts.fix}`,
    });
  });

  it('is { ok: false, reason: "invalid" } for a file against its schema, never a partial list', async () => {
    writeAccounts({ budgetName: 'X' });
    expect(await loadSyncAccounts()).toEqual({
      ok: false,
      reason: 'invalid',
      message:
        "config/accounts.json does not match config/accounts.schema.json at (top level): must have required property 'mappings'. " +
        CONFIG_GUIDANCE.accounts.fix,
    });

    writeAccounts({ mappings: [MAX, { ...MAX, ynabAccountId: 'acct-2' }] });
    expect(await loadSyncAccounts()).toMatchObject({ ok: false, reason: 'invalid' });
  });

  // Root ignores file permissions, so this would pass vacuously (no EACCES ever raised) under
  // root — CI runners and the owner's machine are not root, but skip defensively rather than
  // assert a false negative.
  it.skipIf(process.getuid?.() === 0)(
    'a real read failure (EACCES) is invalid, naming the code — never "missing", never a silently empty config',
    async () => {
      const file = path.join(configDir, 'accounts.json');
      writeAccounts({ mappings: [MAX] });
      chmodSync(file, 0o000);
      try {
        expect(await loadSyncAccounts()).toEqual({
          ok: false,
          reason: 'invalid',
          message: `config/accounts.json could not be read (EACCES). ${CONFIG_GUIDANCE.accounts.fix}`,
        });
        expect((await loadAccountsConfig()).status).toMatchObject({
          status: 'invalid',
          reason: 'could not be read (EACCES)',
        });
      } finally {
        chmodSync(file, 0o600); // so afterEach's rm can delete the temp root
      }
    }
  );
});
