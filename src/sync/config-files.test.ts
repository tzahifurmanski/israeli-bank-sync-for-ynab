import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_FILE_KINDS,
  CONFIG_GUIDANCE,
  ConfigFileError,
  ENUM_WORDS,
  MAX_REPORTED_PATHS,
  PATTERN_WORDS,
  checkConfigDocument,
  configFileName,
  describeJsonSyntaxError,
  isConfigFileError,
  missingConfigMessage,
  readConfigFile,
  reportConfigFile,
  summarizeIssues,
  type ConfigFileKind,
} from './config-files.js';
import { CONFIG_DIR, FIXTURES_DIR, readConfigJson } from './test-support/config-files.js';
import { SYNC_PROVIDERS } from './sync-providers.js';
import { OP_NAME_PATTERN } from '../../mcp-servers/israeli-banks/src/op-name.js';

/**
 * The ONE config validator (DECISIONS #122): every live file is read, parsed and checked
 * against its committed schema here, and every message it builds names the file, paths and
 * the fix, never a value. Real fs in a temp dir; the schemas are the committed ones.
 */

/** A value no message may ever repeat: shaped like a card number and a secret. */
const SECRET = 'S3CR3T-7101-4242';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'ynab-config-files-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const writeLive = (kind: ConfigFileKind, content: unknown): Promise<void> =>
  writeFile(
    path.join(dir, `${kind}.json`),
    typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    'utf8'
  );

/** The ConfigFileError a read throws; fails the test if nothing is thrown. */
async function readError(kind: ConfigFileKind): Promise<ConfigFileError> {
  const error = await readConfigFile(dir, kind).then(
    () => undefined,
    (e: unknown) => e
  );
  if (!isConfigFileError(error))
    throw new Error(`expected a ConfigFileError, got ${String(error)}`);
  return error;
}

/** What `/mappings/N/provider` says for a provider the app does not sync (DECISIONS #147). */
const NOT_SYNCED_WORDS =
  'must be a provider the app syncs (hapoalim, oneZero, max, visaCal, isracard or amex): the ' +
  'app cannot sync another bank or card, so remove the account or change its provider';

const MAPPING = {
  ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
  ynabAccountName: 'Max - 7101',
  provider: 'max',
};

describe('the file set', () => {
  it('covers exactly the committed schemas', () => {
    const schemas = fs
      .readdirSync(CONFIG_DIR)
      .filter((name) => name.endsWith('.schema.json'))
      .map((name) => name.replace('.schema.json', ''))
      .sort();
    expect([...CONFIG_FILE_KINDS].sort()).toEqual(schemas);
  });

  it.each(CONFIG_FILE_KINDS)(
    'the committed %s example loads as a live file, with no warning',
    async (kind) => {
      await writeLive(kind, readConfigJson(`${kind}.example.json`));
      await expect(readConfigFile(dir, kind)).resolves.toMatchObject({
        status: 'ok',
        warnings: [],
      });
    }
  );

  it.each(['provider-rules', 'category-rules', 'payee-aliases'] as const)(
    'the %s test fixture loads as a live file, with no warning',
    async (kind) => {
      await writeLive(kind, fs.readFileSync(path.join(FIXTURES_DIR, `${kind}.json`), 'utf8'));
      await expect(readConfigFile(dir, kind)).resolves.toMatchObject({
        status: 'ok',
        warnings: [],
      });
    }
  );
});

describe('readConfigFile', () => {
  it('a missing file is a state, never an error', async () => {
    await expect(readConfigFile(dir, 'accounts')).resolves.toEqual({ status: 'missing' });
  });

  it('a file that is there and cannot be read is unusable, naming the code', async () => {
    await mkdir(path.join(dir, 'accounts.json')); // EISDIR, not ENOENT

    const error = await readError('accounts');

    expect(error.reason).toBe('could not be read (EISDIR)');
    expect(error.message).toBe(
      `config/accounts.json could not be read (EISDIR). ${CONFIG_GUIDANCE.accounts.fix}`
    );
    expect(error.kind).toBe('accounts');
  });

  it('a schema violation names the file, the schema and the path, in the full message', async () => {
    await writeLive('accounts', { mappings: [{ ...MAPPING, provider: 'maxx' }] });

    const error = await readError('accounts');

    expect(error.message).toBe(
      'config/accounts.json does not match config/accounts.schema.json at /mappings/0/provider: ' +
        `${NOT_SYNCED_WORDS}. ${CONFIG_GUIDANCE.accounts.fix}`
    );
  });

  it.each(['leumi', 'discount', 'mizrahi', 'beyahadBishvilha'])(
    'an account at %s, a bank the library knows and the app does not sync, is a config error',
    async (provider) => {
      await writeLive('accounts', {
        mappings: [MAPPING, { ...MAPPING, ynabAccountName: 'Checking', provider }],
      });

      const error = await readError('accounts');

      expect(error.reason).toBe(
        `does not match config/accounts.schema.json at /mappings/1/provider: ${NOT_SYNCED_WORDS}`
      );
      expect(error.message).not.toContain(provider); // the schema's words, never the file's value
    }
  );

  it('every provider the app syncs loads, Amex included', async () => {
    await writeLive('accounts', {
      mappings: SYNC_PROVIDERS.map((provider) => ({ ...MAPPING, provider })),
    });

    await expect(readConfigFile(dir, 'accounts')).resolves.toMatchObject({ status: 'ok' });
  });

  it('an empty mappings list breaks the schema (minItems), it is not an empty config', async () => {
    await writeLive('accounts', { mappings: [] });

    expect((await readError('accounts')).reason).toBe(
      'does not match config/accounts.schema.json at /mappings: must NOT have fewer than 1 items'
    );
  });

  it('an unknown key is a warning, not a failure: the file still loads', async () => {
    await writeLive('accounts', { comment: 'mine', mappings: [{ ...MAPPING, nickname: 'x' }] });

    await expect(readConfigFile(dir, 'accounts')).resolves.toEqual({
      status: 'ok',
      doc: { comment: 'mine', mappings: [{ ...MAPPING, nickname: 'x' }] },
      text: await readFile(path.join(dir, 'accounts.json'), 'utf8'),
      warnings: ['(top level): unknown key "comment"', '/mappings/0: unknown key "nickname"'],
    });
  });

  it('caps the warnings at the same five paths, then a count', async () => {
    const mappings = Array.from({ length: 7 }, () => ({ ...MAPPING, extra: 1 }));
    await writeLive('accounts', { mappings });

    const read = await readConfigFile(dir, 'accounts');

    expect(read.status === 'ok' && read.warnings).toEqual([
      '/mappings/0: unknown key "extra"',
      '/mappings/1: unknown key "extra"',
      '/mappings/2: unknown key "extra"',
      '/mappings/3: unknown key "extra"',
      '/mappings/4: unknown key "extra"',
      'and 2 more',
    ]);
  });

  it('a long unknown key name is cut, so the message stays a message', async () => {
    await writeLive('accounts', { mappings: [MAPPING], ['k'.repeat(60)]: 1 });

    const read = await readConfigFile(dir, 'accounts');

    expect(read.status === 'ok' && read.warnings).toEqual([
      `(top level): unknown key "${'k'.repeat(40)}…"`,
    ]);
  });
});

describe('the schema words cover every schema', () => {
  /** Every string value of a `pattern` key in a schema, wherever it sits. */
  function patternsIn(node: unknown): string[] {
    if (Array.isArray(node)) return node.flatMap(patternsIn);
    if (node === null || typeof node !== 'object') return [];
    return Object.entries(node).flatMap(([key, value]) =>
      key === 'pattern' && typeof value === 'string' ? [value] : patternsIn(value)
    );
  }

  it('every pattern in config/*.schema.json has friendlier words (never ajv quoting a regex)', () => {
    const patterns = CONFIG_FILE_KINDS.flatMap((kind) =>
      patternsIn(readConfigJson(`${kind}.schema.json`))
    );

    expect(patterns.length).toBeGreaterThan(0); // the sweep is not vacuous
    expect(patterns.filter((pattern) => !(pattern in PATTERN_WORDS))).toEqual([]);
  });
});

describe('the enum words point at real enums', () => {
  /** The node a `config/<kind>.schema.json#/a/b` key names, or undefined. */
  function nodeAt(key: string): unknown {
    const match = /^config\/(.+)\.schema\.json#(\/.*)$/.exec(key);
    if (!match) return undefined;
    const [, kind = '', pointer = ''] = match;
    let node: unknown = readConfigJson(`${kind}.schema.json`);
    for (const segment of pointer.split('/').slice(1)) {
      node = node !== null && typeof node === 'object' ? Reflect.get(node, segment) : undefined;
    }
    return node;
  }

  it('every ENUM_WORDS key names an enum in a committed schema (a moved enum fails here)', () => {
    const keys = Object.keys(ENUM_WORDS);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(Array.isArray(nodeAt(key))).toBe(true);
  });
});

describe('a schema failure names at most five paths, with the schema’s words, never a value', () => {
  it(`stops at ${MAX_REPORTED_PATHS} paths and counts the rest`, async () => {
    const mappings = Array.from({ length: 8 }, () => ({ ...MAPPING, provider: SECRET }));
    await writeLive('accounts', { mappings });

    const { reason } = await readError('accounts');

    expect(reason).toBe(
      'does not match config/accounts.schema.json at ' +
        [0, 1, 2, 3, 4].map((i) => `/mappings/${i}/provider: ${NOT_SYNCED_WORDS}`).join('; ') +
        ' (and 3 more)'
    );
  });

  it.each<[string, unknown]>([
    ['an id that is not one', { mappings: [{ ...MAPPING, ynabAccountId: SECRET }] }],
    ['a provider nobody knows', { mappings: [{ ...MAPPING, provider: SECRET }] }],
    ['a kind that is not bank or card', { mappings: [{ ...MAPPING, kind: SECRET }] }],
    ['a number where text belongs', { mappings: [{ ...MAPPING, owner: 7101424242 }] }],
    [
      'an empty name beside a secret',
      { mappings: [{ ...MAPPING, ynabAccountName: '', itemName: SECRET }] },
    ],
    ['a secret as the whole file', JSON.stringify(SECRET)],
  ])('%s: the message never repeats the value', async (_label, doc) => {
    await writeLive('accounts', doc);

    const { message } = await readError('accounts');

    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('7101424242');
    expect(message).toMatch(
      /^config\/accounts\.json does not match config\/accounts\.schema\.json at /
    );
  });

  // Keywords `describeSchemaError` does not special-case fall through to ajv's own message.
  // Each case puts the secret where that keyword reports, so a message built from the
  // instance (ajv's `data`, a `params` field holding it) would carry it.
  it.each<[string, ConfigFileKind, unknown, string]>([
    [
      'maxLength',
      'accounts',
      { mappings: [{ ...MAPPING, owner: SECRET.repeat(4) }] },
      '/mappings/0/owner: must NOT have more than 40 characters',
    ],
    [
      'type',
      'accounts',
      { mappings: [{ ...MAPPING, providerAccountNumber: 4580710142424242 }] },
      '/mappings/0/providerAccountNumber: must be string',
    ],
    [
      'const (a skip rule whose only condition is not `true`)',
      'provider-rules',
      { providers: { max: { skipRules: [{ zeroAmountOnly: false, reason: SECRET }] } } },
      '/providers/max/skipRules/0/zeroAmountOnly: must be equal to constant',
    ],
    [
      'minLength',
      'category-rules',
      { rules: [{ pattern: SECRET, categoryName: '' }] },
      '/rules/0/categoryName: must NOT have fewer than 1 characters',
    ],
  ])('%s: ajv’s own words, by path, never the value', async (_keyword, kind, doc, expected) => {
    await writeLive(kind, doc);

    const { message } = await readError(kind);

    expect(message).toContain(expected);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('4580710142424242');
  });

  it('says what a YNAB account id looks like instead of quoting the regex', async () => {
    await writeLive('accounts', { mappings: [{ ...MAPPING, ynabAccountId: 'acct-1' }] });

    expect((await readError('accounts')).reason).toBe(
      'does not match config/accounts.schema.json at /mappings/0/ynabAccountId: must be a YNAB ' +
        'account id: lowercase hex in UUID shape (00000000-0000-0000-0000-000000000000)'
    );
  });

  it('lists a short enum’s values (they come from the schema, not the file)', async () => {
    await writeLive('accounts', { mappings: [{ ...MAPPING, kind: 'savings' }] });

    expect((await readError('accounts')).reason).toBe(
      'does not match config/accounts.schema.json at /mappings/0/kind: must be one of: bank, card'
    );
  });

  it('a missing required key, and several problems at one path, read as one entry', async () => {
    await writeLive('accounts', { mappings: [{ provider: 'max' }] });

    expect((await readError('accounts')).reason).toBe(
      'does not match config/accounts.schema.json at /mappings/0: ' +
        "must have required property 'ynabAccountId'; must have required property 'ynabAccountName'"
    );
  });

  it('an anyOf (a skip rule with no condition) says once what any branch accepts', async () => {
    await writeLive('provider-rules', { providers: { max: { skipRules: [{ reason: 'why' }] } } });

    expect((await readError('provider-rules')).reason).toBe(
      'does not match config/provider-rules.schema.json at /providers/max/skipRules/0: ' +
        'must have one of: descriptionPattern, memoPattern, zeroAmountOnly'
    );
  });

  it('a card suffix rule says "exactly 4 digits" instead of the pattern', async () => {
    await writeLive('provider-rules', {
      providers: {
        hapoalim: {
          cardTransferRules: [{ descriptionPattern: 'x', memoLast4: '71O1', targetAccount: 'A' }],
        },
      },
    });

    expect((await readError('provider-rules')).reason).toBe(
      'does not match config/provider-rules.schema.json at ' +
        '/providers/hapoalim/cardTransferRules/0/memoLast4: must be exactly 4 digits'
    );
  });
});

describe('the logins of accounts.json (where each login is in 1Password)', () => {
  const logins = (source: unknown) => ({ mappings: [MAPPING], logins: { Max: source } });

  it('accepts a vault, an item and field names, each on its own', async () => {
    for (const source of [
      {},
      { vault: 'Alex' },
      { item: 'abcdefghijklmnopqrstuvwxyz' },
      { vault: 'Sam', item: 'Max website', fields: { username: 'email_1' } },
    ]) {
      await writeLive('accounts', logins(source));
      await expect(readConfigFile(dir, 'accounts')).resolves.toMatchObject({
        status: 'ok',
        warnings: [],
      });
    }
  });

  it.each(['vault', 'item'])('a %s name op refuses says to use the ID, unquoted', async (key) => {
    await writeLive('accounts', logins({ [key]: 'Alex & Sam' }));

    const { reason } = await readError('accounts');

    expect(reason).toBe(
      `does not match config/accounts.schema.json at /logins/(entry 1)/${key}: must be a 1Password ` +
        'name of letters, digits, spaces and . _ ( ) - only; for any other name, use the ID'
    );
  });

  it('a field name with a space is refused, in words', async () => {
    await writeLive('accounts', logins({ fields: { username: 'user name' } }));

    expect((await readError('accounts')).reason).toBe(
      'does not match config/accounts.schema.json at /logins/(entry 1)/fields/(entry 1): must be a ' +
        '1Password field name or ID of letters, digits and _ only'
    );
  });

  it("the schema's name pattern is the one op names are checked with", () => {
    const schema = readConfigJson('accounts.schema.json') as {
      definitions: { LoginSource: { properties: Record<'vault' | 'item', { pattern: string }> } };
    };
    const { vault, item } = schema.definitions.LoginSource.properties;
    expect([vault.pattern, item.pattern]).toEqual([OP_NAME_PATTERN.source, OP_NAME_PATTERN.source]);
  });
});

describe('the payee-alias store is lenient, and its keys are bank descriptions', () => {
  it('an entry the store passes over is a warning by entry number, never by its key', async () => {
    await writeLive('payee-aliases', {
      aliases: { 'שופרסל דיל': 'שופרסל', [SECRET]: 7101, 'בי דראגסטורס': '' },
    });

    await expect(readConfigFile(dir, 'payee-aliases')).resolves.toMatchObject({
      status: 'ok',
      warnings: [
        '/aliases/(entry 2): passed over: must be string',
        '/aliases/(entry 3): passed over: must NOT have fewer than 1 characters',
      ],
    });
  });

  it('a file with no aliases object is unusable', async () => {
    await writeLive('payee-aliases', { aliases: [SECRET] });

    const error = await readError('payee-aliases');

    expect(error.message).toBe(
      'config/payee-aliases.json does not match config/payee-aliases.schema.json at /aliases: ' +
        `must be object. ${CONFIG_GUIDANCE['payee-aliases'].fix}`
    );
    expect(error.message).not.toContain(SECRET);
  });
});

describe('describeJsonSyntaxError says where, never quotes the text', () => {
  it.each<[string, string, string]>([
    [
      'a trailing comma',
      '{\n  "a": 1,\n}',
      'is not valid JSON at line 3, column 1: expected double-quoted property name',
    ],
    [
      'a missing comma',
      '{"a": "b"\n "c": 1}',
      "is not valid JSON at line 2, column 2: expected ',' or '}' after property value",
    ],
    [
      'a comment where a key belongs',
      '{\n  // mine\n  "a": 1\n}',
      "is not valid JSON at line 2, column 3: expected property name or '}'",
    ],
    // V8 gives no position for an unexpected token, and quotes the text instead.
    [
      'an unquoted value',
      `{"a": ${SECRET}}`,
      'is not valid JSON at line 1, column 7: unexpected character',
    ],
    [
      'a cut-off file',
      '{"mappings": [',
      'is not valid JSON at line 1, column 15: the file ends too early',
    ],
    [
      'an unterminated string',
      `{"a": "${SECRET}`,
      'is not valid JSON at line 1, column 24: unterminated string',
    ],
    ['an empty file', '  \n', 'is empty'],
    [
      'a byte-order mark',
      '﻿{}',
      'is not valid JSON: it starts with a byte-order mark; save it as UTF-8 without one',
    ],
  ])('%s', (_label, text, expected) => {
    const described = describeJsonSyntaxError(text);

    expect(described).toBe(expected);
    expect(described).not.toContain(SECRET);
    expect(described).not.toContain('mine');
  });

  it('is null for valid JSON', () => {
    expect(describeJsonSyntaxError('{"a": [1, 2]}')).toBeNull();
  });

  it('reaches the message through readConfigFile, with the file name and the fix', async () => {
    await writeLive('category-rules', `{"rules": [${SECRET}]}`);

    expect((await readError('category-rules')).message).toBe(
      'config/category-rules.json is not valid JSON at line 1, column 12: unexpected character. ' +
        CONFIG_GUIDANCE['category-rules'].fix
    );
  });
});

describe('checkConfigDocument', () => {
  it('accepts a valid document with no issues', async () => {
    await expect(checkConfigDocument('accounts', { mappings: [MAPPING] })).resolves.toEqual({
      errors: [],
      warnings: [],
    });
  });

  it('can be called concurrently (the schemas compile once)', async () => {
    const results = await Promise.all(
      CONFIG_FILE_KINDS.map((kind) => checkConfigDocument(kind, {}))
    );
    expect(results.map((r) => r.errors.length > 0)).toEqual([true, true, true, true]);
  });
});

describe('summarizeIssues', () => {
  it('joins up to five and counts the rest', () => {
    const issues = Array.from({ length: 6 }, (_, i) => ({ path: `/${i}`, message: 'm' }));
    expect(summarizeIssues(issues)).toBe('/0: m; /1: m; /2: m; /3: m; /4: m (and 1 more)');
    expect(summarizeIssues(issues.slice(0, 1))).toBe('/0: m');
  });
});

describe('ConfigFileError and isConfigFileError', () => {
  it('is recognised by shape, so two module copies still agree', () => {
    const lookalike = Object.assign(new Error('x'), {
      name: 'ConfigFileError',
      kind: 'accounts',
      reason: 'r',
    });
    expect(isConfigFileError(new ConfigFileError('accounts', 'is empty'))).toBe(true);
    expect(isConfigFileError(lookalike)).toBe(true);
    expect(isConfigFileError(new Error('config/accounts.json is empty'))).toBe(false);
    expect(
      isConfigFileError(
        Object.assign(new Error('x'), { name: 'ConfigFileError', kind: 'other', reason: 'r' })
      )
    ).toBe(false);
    expect(isConfigFileError('ConfigFileError')).toBe(false);
  });

  it('names the file and the fix around the reason', () => {
    expect(new ConfigFileError('provider-rules', 'is empty').message).toBe(
      `config/provider-rules.json is empty. ${CONFIG_GUIDANCE['provider-rules'].fix}`
    );
    expect(configFileName('payee-aliases')).toBe('config/payee-aliases.json');
    expect(missingConfigMessage('accounts')).toBe(
      `config/accounts.json is missing. ${CONFIG_GUIDANCE.accounts.missing}`
    );
  });
});

describe('reportConfigFile', () => {
  it('missing: says what that means', async () => {
    await expect(
      reportConfigFile('provider-rules', () => Promise.resolve({ status: 'missing' as const }))
    ).resolves.toEqual({
      file: 'config/provider-rules.json',
      status: 'missing',
      advice: CONFIG_GUIDANCE['provider-rules'].missing,
    });
  });

  it('ok, with and without warnings', async () => {
    await expect(
      reportConfigFile('accounts', () => Promise.resolve({ status: 'ok' as const, warnings: [] }))
    ).resolves.toEqual({ file: 'config/accounts.json', status: 'ok' });
    await expect(
      reportConfigFile('accounts', () =>
        Promise.resolve({ status: 'ok' as const, warnings: ['(top level): unknown key "x"'] })
      )
    ).resolves.toEqual({
      file: 'config/accounts.json',
      status: 'ok',
      warnings: ['(top level): unknown key "x"'],
    });
  });

  it('invalid: the reason and the fix', async () => {
    await expect(
      reportConfigFile('category-rules', () =>
        Promise.reject(new ConfigFileError('category-rules', 'is empty'))
      )
    ).resolves.toEqual({
      file: 'config/category-rules.json',
      status: 'invalid',
      reason: 'is empty',
      advice: CONFIG_GUIDANCE['category-rules'].fix,
    });
  });

  it('anything that is not this file’s config error propagates', async () => {
    await expect(
      reportConfigFile('accounts', () => Promise.reject(new Error('disk on fire')))
    ).rejects.toThrow('disk on fire');
    await expect(
      reportConfigFile('accounts', () =>
        Promise.reject(new ConfigFileError('provider-rules', 'is empty'))
      )
    ).rejects.toThrow('config/provider-rules.json is empty');
  });
});
