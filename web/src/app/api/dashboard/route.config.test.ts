// @vitest-environment node
/**
 * `GET /api/dashboard` against REAL config files (DECISIONS #122): every live file's state —
 * ok, missing, invalid with its reason — reaches the response, and no reason ever carries a
 * value from the file. Only the project root is mocked; the loaders, the validator and the
 * session store run for real on a temp root.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { routeRequest } from '@/lib/test-support/route-request';
import { CONFIG_GUIDANCE, type ConfigFileKind, type ConfigFileReport } from '@sync/config-files';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { GET } from './route';

/**
 * Recognisable: if a reason ever echoes file content, this shows up. It is not shaped like a key
 * (the secret scan reads tests too), and it starts with `t` so the unquoted copy in NOT_JSON
 * breaks at its second character, the position the tests below name.
 */
const SECRET = 'the-marker-value-71017102';

const VALID: Record<ConfigFileKind, unknown> = {
  accounts: {
    budgetName: 'Family',
    mappings: [
      {
        ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
        ynabAccountName: 'Max - 7101',
        provider: 'max',
      },
    ],
  },
  'provider-rules': { providers: { max: { skipRules: [{ zeroAmountOnly: true, reason: 'r' }] } } },
  'category-rules': { rules: [{ pattern: 'cafe', categoryName: 'Dining Out' }] },
  'payee-aliases': { aliases: { 'SHOP 1': 'Shop' } },
};

/** One broken file per kind: not JSON, with the secret where V8 would quote it (it gives up at the "o": "t" could still start `true`). */
const NOT_JSON = `{"x": ${SECRET}}`;

/** One schema violation per kind, the secret placed where a value is reported. */
const AGAINST_SCHEMA: Record<ConfigFileKind, unknown> = {
  accounts: { mappings: [{ ynabAccountId: SECRET, ynabAccountName: 'A', provider: 'max' }] },
  'provider-rules': { providers: { max: { transferRules: [{ descriptionPattern: SECRET }] } } },
  'category-rules': { rules: [{ pattern: SECRET, categoryName: 7101 }] },
  'payee-aliases': { aliases: SECRET },
};

let root: string;
const write = (kind: ConfigFileKind, content: unknown): void =>
  writeFileSync(
    path.join(root, 'config', `${kind}.json`),
    typeof content === 'string' ? content : JSON.stringify(content)
  );

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ynab-dashboard-config-'));
  current.root = root;
  mkdirSync(path.join(root, 'config'), { recursive: true });
  mkdirSync(path.join(root, 'data', 'sessions'), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Body {
  accounts: unknown[];
  budgetName: string;
  configStatus: string;
  configReason?: string;
  configFiles: ConfigFileReport[];
}

async function dashboard(): Promise<Body> {
  const res = await GET(routeRequest('/api/dashboard'));
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

const fileReport = (body: Body, kind: ConfigFileKind): ConfigFileReport | undefined =>
  body.configFiles.find((f) => f.file === `config/${kind}.json`);

describe('GET /api/dashboard — the config files’ state', () => {
  it('nothing configured: accounts missing, and every optional file missing with what it means', async () => {
    const body = await dashboard();

    expect(body.accounts).toEqual([]);
    expect(body.configStatus).toBe('missing');
    expect(body).not.toHaveProperty('configReason');
    expect(body.configFiles).toEqual(
      (['accounts', 'provider-rules', 'category-rules', 'payee-aliases'] as const).map((kind) => ({
        file: `config/${kind}.json`,
        status: 'missing',
        advice: CONFIG_GUIDANCE[kind].missing,
      }))
    );
  });

  it('every file valid: ok across the board, and the accounts are shown', async () => {
    for (const [kind, doc] of Object.entries(VALID)) write(kind as ConfigFileKind, doc);

    const body = await dashboard();

    expect(body.configStatus).toBe('ok');
    expect(body.accounts).toHaveLength(1);
    expect(body.budgetName).toBe('Family');
    expect(body.configFiles.map((f) => f.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('accounts.json not JSON: invalid with where it breaks, no accounts, no budget name from it', async () => {
    write('accounts', NOT_JSON);

    const body = await dashboard();

    expect(body.configStatus).toBe('invalid');
    expect(body.configReason).toBe('is not valid JSON at line 1, column 8: unexpected character');
    expect(body.accounts).toEqual([]);
    expect(body.budgetName).toBe('YNAB');
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it('accounts.json against its schema: invalid, by path', async () => {
    write('accounts', AGAINST_SCHEMA.accounts);

    const body = await dashboard();

    expect(body.configStatus).toBe('invalid');
    expect(body.configReason).toMatch(
      /^does not match config\/accounts\.schema\.json at \/mappings\/0\/ynabAccountId: must be a YNAB account id/
    );
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it.each(['provider-rules', 'category-rules', 'payee-aliases'] as const)(
    '%s: invalid when not JSON and when against its schema — with valid accounts, the dashboard still shows them',
    async (kind) => {
      write('accounts', VALID.accounts);

      write(kind, NOT_JSON);
      const notJson = await dashboard();
      expect(notJson.configStatus).toBe('ok');
      expect(notJson.accounts).toHaveLength(1);
      expect(fileReport(notJson, kind)).toEqual({
        file: `config/${kind}.json`,
        status: 'invalid',
        reason: 'is not valid JSON at line 1, column 8: unexpected character',
        advice: CONFIG_GUIDANCE[kind].fix,
      });

      write(kind, AGAINST_SCHEMA[kind]);
      const against = await dashboard();
      expect(fileReport(against, kind)).toMatchObject({
        status: 'invalid',
        reason: expect.stringMatching(
          new RegExp(`^does not match config/${kind}\\.schema\\.json at /`)
        ),
      });

      expect(JSON.stringify([notJson, against])).not.toContain(SECRET);
    }
  );

  it('a provider-rules file the schema accepts but the engine refuses is invalid too, as the worker would find it', async () => {
    write('accounts', VALID.accounts);
    write('provider-rules', {
      providers: {
        max: { transferRules: [{ descriptionPattern: `(${SECRET}`, targetAccount: 'A' }] },
      },
    });

    const body = await dashboard();

    expect(fileReport(body, 'provider-rules')).toMatchObject({
      status: 'invalid',
      reason: 'has an invalid regex (Unterminated group) in provider "max" transferRules[0]',
    });
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it('unknown keys and passed-over alias entries are warnings on an ok file', async () => {
    write('accounts', { ...(VALID.accounts as object), note: 'mine' });
    write('payee-aliases', { aliases: { [SECRET]: 7101 } });

    const body = await dashboard();

    expect(fileReport(body, 'accounts')).toEqual({
      file: 'config/accounts.json',
      status: 'ok',
      warnings: ['(top level): unknown key "note"'],
    });
    expect(fileReport(body, 'payee-aliases')).toEqual({
      file: 'config/payee-aliases.json',
      status: 'ok',
      warnings: ['/aliases/(entry 1): passed over: must be string'],
    });
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });
});
