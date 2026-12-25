import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { loadConfiguredCredentials, pickLogin, readPlannedCredentials } from './credential-load.js';
import { planCredentialSources, type AccountsCredentialConfig } from './credential-plan.js';
import { redact } from '../sync/redact.js';
import { OpTimeoutError } from './op-exec.js';
import { serializeTokenItem } from './op-token-item.js';
import { fakeInject, missingItemText, opError } from './test-support/fake-inject.js';
import { CredentialBundleParseError, CredentialConfigError, CredentialReadError } from './types.js';

const LOC = { vault: 'App', item: 'Creds' };
const NOW = new Date('2026-12-23T10:00:00.000Z');
const SAM_ITEM = 'abcdefghijklmnopqrstuvwxyz';

/** Three logins in three vaults, one of them set by ID and one of them OneZero. */
const CONFIG: AccountsCredentialConfig = {
  mappings: [
    { provider: 'isracard', itemName: 'Isracard' },
    { provider: 'isracard', itemName: 'Isracard-Sam' },
    { provider: 'oneZero' },
  ],
  logins: {
    'Isracard-Sam': { vault: 'Sam', item: SAM_ITEM, fields: { id: 'username' } },
    OneZero: { vault: 'Alex', fields: { email: 'username' } },
  },
};

const TOKENS = serializeTokenItem({
  schemaVersion: 1,
  updatedAt: NOW.toISOString(),
  oneZero: { OneZero: { otpLongTermToken: 'token-1', phone: '+972500000000' } },
});

const FIELDS: Readonly<Record<string, string>> = {
  'op://App/ynab_api_token/password': 'ynab-1',
  'op://App/Isracard/id': '000000018',
  'op://App/Isracard/card6Digits': '710100',
  'op://App/Isracard/password': 'pw-1\n',
  [`op://Sam/${SAM_ITEM}/username`]: '000000026',
  [`op://Sam/${SAM_ITEM}/card6Digits`]: '710200',
  [`op://Sam/${SAM_ITEM}/password`]: 'pw-2',
  'op://Alex/OneZero/username': 'alex@example.invalid',
  'op://Alex/OneZero/password': 'pw-3',
  'op://App/Creds-tokens/tokens': TOKENS,
};

const without = (...prefixes: string[]): Record<string, string> =>
  Object.fromEntries(
    Object.entries(FIELDS).filter(([ref]) => !prefixes.some((prefix) => ref.startsWith(prefix)))
  );

const read = (exec: ReturnType<typeof fakeInject>['exec'], config = CONFIG) =>
  readPlannedCredentials(planCredentialSources(config, LOC), { ...LOC, exec, now: () => NOW });

function errorOf(run: () => unknown): Error {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  // The raw exec error carries op's output: never attached, never quoted.
  expect(caught).not.toHaveProperty('cause');
  expect(inspect(caught)).not.toMatch(/exec-std(out|err)-marker|pw-\d|token-1|ynab-1/);
  const error = caught as Error;
  // The screen and the log show it through redact(), whose rule for `password: x` would hide a
  // word of a sentence such as "1Password: the login …".
  const [sentence = ''] = error.message.split(' op error: ');
  expect(redact(sentence)).toBe(sentence);
  return error;
}

describe('readPlannedCredentials', () => {
  it('fills every login from its own vault, in one call', () => {
    const { exec, calls } = fakeInject(FIELDS);

    const { bundle, tokens } = read(exec);

    expect(calls).toHaveLength(1);
    expect(bundle.ynab).toEqual({ accessToken: 'ynab-1' });
    expect(bundle.banks).toEqual({
      Isracard: {
        provider: 'isracard',
        fields: { id: '000000018', card6Digits: '710100', password: 'pw-1' },
      },
      'Isracard-Sam': {
        provider: 'isracard',
        fields: { id: '000000026', card6Digits: '710200', password: 'pw-2' },
      },
      OneZero: {
        provider: 'oneZero',
        fields: {
          email: 'alex@example.invalid',
          password: 'pw-3',
          otpLongTermToken: 'token-1',
          phone: '+972500000000',
        },
      },
    });
    expect(bundle.updatedAt).toBe(NOW.toISOString());
    expect(tokens?.oneZero.OneZero?.otpLongTermToken).toBe('token-1');
  });

  it('a saved token goes to its own OneZero login only', () => {
    const saved = serializeTokenItem({
      schemaVersion: 1,
      updatedAt: NOW.toISOString(),
      oneZero: {
        Isracard: { otpLongTermToken: 'not-for-a-card' },
        'OneZero-Gone': { otpLongTermToken: 'orphan' },
      },
    });
    const { bundle, tokens } = read(
      fakeInject({ ...FIELDS, 'op://App/Creds-tokens/tokens': saved }).exec
    );
    expect(bundle.banks.Isracard?.fields).not.toHaveProperty('otpLongTermToken');
    expect(bundle.banks.OneZero?.fields).not.toHaveProperty('otpLongTermToken');
    expect(bundle.banks).not.toHaveProperty('OneZero-Gone');
    // Kept, so the next save does not drop it.
    expect(tokens?.oneZero['OneZero-Gone']?.otpLongTermToken).toBe('orphan');
  });

  it('reads the saved tokens without a OneZero login only when asked to', () => {
    const config: AccountsCredentialConfig = { mappings: [{ provider: 'isracard' }] };
    const { exec, calls } = fakeInject(FIELDS);

    expect(read(exec, config).tokens).toBeNull();
    expect(calls[0]?.input).not.toContain('Creds-tokens');

    const plan = planCredentialSources(config, { ...LOC, readSavedTokens: true });
    const { bundle, tokens } = readPlannedCredentials(plan, { ...LOC, exec });
    expect(tokens?.oneZero.OneZero?.otpLongTermToken).toBe('token-1');
    expect(Object.keys(bundle.banks)).toEqual(['Isracard']);
  });

  it('the bundle never prints its values', () => {
    const { bundle } = read(fakeInject(FIELDS).exec);
    expect(JSON.stringify(bundle)).toBe('"[REDACTED CredentialBundle]"');
    expect(inspect(bundle)).toBe('[REDACTED CredentialBundle]');
  });

  it.each([
    ['item', without('op://App/Creds-tokens')],
    ['field', { ...without('op://App/Creds-tokens'), 'op://App/Creds-tokens/other': 'x' }],
  ])('a missing token %s is read around, once: OneZero has no token yet', (_label, fields) => {
    const { exec, calls } = fakeInject(fields);

    const { bundle, tokens } = read(exec);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.input).not.toContain('Creds-tokens');
    expect(tokens).toBeNull();
    expect(bundle.banks.OneZero?.fields).toEqual({
      email: 'alex@example.invalid',
      password: 'pw-3',
    });
    expect(bundle.banks['Isracard-Sam']?.fields.password).toBe('pw-2');
  });

  it.each([
    ['by name', 'op://App/Isracard/', 'Isracard'],
    ['by ID', `op://Sam/${SAM_ITEM}/`, 'Isracard-Sam'],
  ])('a missing login item (%s) names the login and is not retried', (_label, prefix, login) => {
    const { exec, calls } = fakeInject(without(prefix));

    const error = errorOf(() => read(exec));

    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(CredentialReadError);
    expect(error.message).toContain(`the login "${login}"`);
    expect(error.message).toContain('if you moved it to another vault, its ID changed');
  });

  it('a login whose name starts another one is not blamed for it', () => {
    const { message } = errorOf(() =>
      read(fakeInject(without('op://App/Isracard-Sam/')).exec, { mappings: CONFIG.mappings })
    );
    expect(message).toContain('the login "Isracard-Sam"');
    expect(message).not.toContain('"Isracard"');
  });

  it("a missing field names the login, the app's field and the item's", () => {
    const { message } = errorOf(() =>
      read(fakeInject(without(`op://Sam/${SAM_ITEM}/username`)).exec)
    );
    expect(message).toContain('the login "Isracard-Sam"');
    expect(message).toContain('"id"');
    expect(message).toContain('"username"');
  });

  it('a missing YNAB token says so', () => {
    const error = errorOf(() => read(fakeInject(without('op://App/ynab_api_token')).exec));
    expect(error).toBeInstanceOf(CredentialReadError);
    expect(error.message).toContain('the YNAB token');
  });

  it.each([
    [`op://Sam/${SAM_ITEM}/password`, /the login "Isracard-Sam".*"password".*empty/],
    ['op://App/ynab_api_token/password', /the YNAB token.*empty/],
  ])('an empty value at %s is refused by name', (ref, expected) => {
    const error = errorOf(() => read(fakeInject({ ...FIELDS, [ref]: ' \n' }).exec));
    expect(error).toBeInstanceOf(CredentialReadError);
    expect(error.message).toMatch(expected);
  });

  it('a name op cannot take says to use the ID', () => {
    const { message } = errorOf(() =>
      read(() => {
        throw opError('invalid secret reference: invalid character in secret path: (');
      })
    );
    expect(message).toContain('ID');
  });

  it('a timeout leads with itself', () => {
    let calls = 0;
    const error = errorOf(() =>
      read(() => {
        calls += 1;
        throw new OpTimeoutError(120_000);
      })
    );
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(CredentialReadError);
    expect(error.message).toMatch(/^1Password did not answer within 120 seconds/);
  });

  it('a dismissed prompt is a read error with the way out, and is not asked again', () => {
    let calls = 0;
    const error = errorOf(() =>
      read(() => {
        calls += 1;
        throw opError(
          'error initializing client: authorization prompt dismissed, please try again'
        );
      })
    );
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(CredentialReadError);
    expect(error.message).toContain('Unlock 1Password');
    expect(error.message).toContain('authorization prompt dismissed');
  });

  it('a damaged token item fails the load and says what to delete', () => {
    const error = errorOf(() =>
      read(fakeInject({ ...FIELDS, 'op://App/Creds-tokens/tokens': '{' }).exec)
    );
    expect(error).toBeInstanceOf(CredentialBundleParseError);
    expect(error.message).toContain('Delete the "Creds-tokens" item');
  });

  it('the fake words a missing item as op does', () => {
    expect(missingItemText('Isracard')).toContain('could not find item Isracard in vault');
    expect(missingItemText(SAM_ITEM)).toContain(`could not find items: ${SAM_ITEM} in batch`);
  });
});

describe('a vault that is not there', () => {
  const failing = (text: string) => (): string => {
    throw opError(text);
  };

  it.each([
    `"Sam" isn't a vault in this account. Specify the vault with its ID or name.`,
    'could not find vault Sam',
  ])('names the vault and its login, not "unlock 1Password" (%s)', (text) => {
    const { message } = errorOf(() => read(failing(text)));
    expect(message).toContain('no vault "Sam", where the login "Isracard-Sam" should be');
    expect(message).toContain('"logins"');
    expect(message).not.toContain('Unlock');
    expect(message).not.toContain('"OneZero"');
  });

  it("the app's own vault: names what is looked for there and the setting", () => {
    const { message } = errorOf(() => read(failing(`"App" isn't a vault in this account.`)));
    expect(message).toContain('the YNAB token or the login "Isracard"');
    expect(message).toContain('YNAB_SYNC_OP_VAULT');
  });
});

describe('loadConfiguredCredentials', () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'credential-load-'));
    delete process.env.YNAB_TOKEN_REF;
  });
  afterEach(async () => {
    process.env = { ...saved };
    await rm(dir, { recursive: true, force: true });
  });

  const account = (extra: object) => ({
    ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
    ynabAccountName: 'Isracard - 7101',
    ...extra,
  });
  const write = (doc: unknown) => writeFile(path.join(dir, 'accounts.json'), JSON.stringify(doc));

  it('reads the accounts and their logins from the config file', async () => {
    await write({
      mappings: CONFIG.mappings.map((m) => account(m)),
      logins: CONFIG.logins,
    });
    const { bundle } = await loadConfiguredCredentials(dir, {
      ...LOC,
      exec: fakeInject(FIELDS).exec,
    });
    expect(Object.keys(bundle.banks)).toEqual(['Isracard', 'Isracard-Sam', 'OneZero']);
  });

  it('with no config file, reads the YNAB token only', async () => {
    const { exec, calls } = fakeInject(FIELDS);
    const { bundle, tokens } = await loadConfiguredCredentials(dir, { ...LOC, exec });
    expect(bundle.ynab.accessToken).toBe('ynab-1');
    expect(bundle.banks).toEqual({});
    expect(tokens).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('YNAB_TOKEN_REF moves the YNAB token', async () => {
    process.env.YNAB_TOKEN_REF = 'op://Alex/YNAB/token';
    const { exec } = fakeInject({ 'op://Alex/YNAB/token': 'ynab-2' });
    const { bundle } = await loadConfiguredCredentials(dir, { ...LOC, exec });
    expect(bundle.ynab.accessToken).toBe('ynab-2');
  });

  it.each([
    ['a file that does not fit its schema', { mappings: [] }, /accounts\.schema\.json/],
    [
      'a login no account uses',
      { mappings: [account({ provider: 'max' })], logins: { Maxx: {} } },
      /"Maxx" matches no account/,
    ],
  ])('%s is a config error, before op runs', async (_label, doc, expected) => {
    await write(doc);
    const { exec, calls } = fakeInject(FIELDS);
    const error = await loadConfiguredCredentials(dir, { ...LOC, exec }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(CredentialConfigError);
    expect((error as Error).message).toMatch(expected);
    expect(calls).toHaveLength(0);
  });
});

describe('pickLogin', () => {
  const { bundle } = read(fakeInject(FIELDS).exec);

  it('is the login of that provider, or the one named', () => {
    expect(pickLogin(bundle, 'oneZero').itemName).toBe('OneZero');
    expect(pickLogin(bundle, 'oneZero', 'OneZero').fields).toBe(bundle.banks.OneZero?.fields);
  });

  it('says what is there when no login fits, and never a value', () => {
    expect(() => pickLogin(bundle, 'hapoalim')).toThrow(
      'config/accounts.json has no hapoalim account'
    );
    expect(() => pickLogin(bundle, 'oneZero', 'OneZero-Sam')).toThrow(
      'config/accounts.json has no oneZero account with the login "OneZero-Sam" (it has "OneZero")'
    );
    expect(() => pickLogin(bundle, 'oneZero', 'Isracard')).toThrow('no oneZero account');
  });
});
