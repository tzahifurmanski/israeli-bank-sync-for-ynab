import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfiguredLogins, savedTokensRef } from './accounts-logins.js';

let scratch = '';
let count = 0;
beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-accounts-logins-'));
});
afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** A repository root, with this text as its `config/accounts.json`. */
function rootWith(text?: string): string {
  count += 1;
  const root = path.join(scratch, String(count));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  if (text !== undefined) fs.writeFileSync(path.join(root, 'config', 'accounts.json'), text);
  return root;
}

const MAPPINGS = [
  { provider: 'max', itemName: 'Max-Alex' },
  { provider: 'max' },
  { provider: 'oneZero' },
];

const withLogins = (logins: unknown): string => JSON.stringify({ mappings: MAPPINGS, logins });

describe('readConfiguredLogins', () => {
  it('is empty with no file, and with no "logins"', () => {
    expect(readConfiguredLogins(rootWith())).toEqual({});
    expect(readConfiguredLogins(rootWith('{"mappings": []}'))).toEqual({});
  });

  it('takes the logins, each part optional', () => {
    const logins = {
      'Max-Alex': { vault: 'Family' },
      OneZero: { item: 'Bank (Alex)', fields: { email: 'username' } },
    };
    expect(readConfiguredLogins(rootWith(JSON.stringify({ mappings: MAPPINGS, logins })))).toEqual(
      logins
    );
  });

  it.each([
    ['not JSON', '{ "private-value"'],
    ['a list', '["private-value"]'],
    ['logins that are a list', '{"logins": ["private-value"]}'],
    [
      'a login that is a text',
      '{"mappings": [{"provider": "max"}], "logins": {"Max": "private-value"}}',
    ],
    [
      'a vault that is a number',
      '{"mappings": [{"provider": "max"}], "logins": {"Max": {"vault": 7}}}',
    ],
    [
      'fields that are a text',
      '{"mappings": [{"provider": "max"}], "logins": {"Max": {"fields": "private-value"}}}',
    ],
    [
      'a field that is a list',
      '{"mappings": [{"provider": "max"}], "logins": {"Max": {"fields": {"username": ["private-value"]}}}}',
    ],
    [
      'a misspelt key',
      '{"mappings": [{"provider": "max"}], "logins": {"Max": {"valut": "private-value"}}}',
    ],
    ['no accounts', '{"logins": {"Max": {"vault": "private-value"}}}'],
    ['a login no account uses', withLogins({ 'Max-Alx': { vault: 'private-value' } })],
    ['a field the bank has not', withLogins({ Max: { fields: { usrname: 'private-value' } } })],
    [
      'a OneZero token, which the app keeps',
      withLogins({ OneZero: { fields: { otpLongTermToken: 'private-value' } } }),
    ],
    [
      'an account of an unknown bank',
      '{"mappings": [{"provider": "private-value"}], "logins": {"Max": {}}}',
    ],
  ])('refuses %s, naming the file and no content', (_name, text) => {
    let message = '';
    try {
      readConfiguredLogins(rootWith(text));
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toMatch(/^config\/accounts\.json /);
    expect(message).toContain('npm run doctor');
    expect(message).not.toContain('private-value');
  });
});

it('a file that is there and cannot be opened is refused, not taken as no logins', () => {
  const root = rootWith();
  fs.mkdirSync(path.join(root, 'config', 'accounts.json'));
  expect(() => readConfiguredLogins(root)).toThrow('config/accounts.json cannot be opened');
});

describe('savedTokensRef', () => {
  it("is the app's token item, in the app's vault", () => {
    expect(savedTokensRef({})).toBe('op://YNAB-Automation/YNAB-Sync-Credentials-tokens/tokens');
    expect(savedTokensRef({ YNAB_SYNC_OP_VAULT: 'App', YNAB_SYNC_OP_ITEM: 'Creds' })).toBe(
      'op://App/Creds-tokens/tokens'
    );
  });
});
