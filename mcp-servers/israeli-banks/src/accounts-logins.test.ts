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
    expect(readConfiguredLogins(rootWith(JSON.stringify({ mappings: [], logins })))).toEqual(
      logins
    );
  });

  it.each([
    ['not JSON', '{ "private-value"'],
    ['a list', '["private-value"]'],
    ['logins that are a list', '{"logins": ["private-value"]}'],
    ['a login that is a text', '{"logins": {"Max": "private-value"}}'],
    ['a vault that is a number', '{"logins": {"Max": {"vault": 7}}}'],
    ['fields that are a text', '{"logins": {"Max": {"fields": "private-value"}}}'],
    ['a field that is a list', '{"logins": {"Max": {"fields": {"username": ["private-value"]}}}}'],
    ['a misspelt key', '{"logins": {"Max": {"valut": "private-value"}}}'],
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

describe('savedTokensRef', () => {
  it("is the app's token item, in the app's vault", () => {
    expect(savedTokensRef({})).toBe('op://YNAB-Automation/YNAB-Sync-Credentials-tokens/tokens');
    expect(savedTokensRef({ YNAB_SYNC_OP_VAULT: 'App', YNAB_SYNC_OP_ITEM: 'Creds' })).toBe(
      'op://App/Creds-tokens/tokens'
    );
  });
});
