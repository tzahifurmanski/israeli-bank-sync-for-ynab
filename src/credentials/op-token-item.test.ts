import {
  emptyTokenItem,
  isTokenItemOneZeroField,
  parseTokenItem,
  readTokenItem,
  serializeTokenItem,
  tokenItemTitle,
  writeTokenItem,
  type TokenItemContent,
} from './op-token-item.js';
import { OpTimeoutError } from './op-exec.js';
import { CredentialBundleParseError, CredentialReadError } from './types.js';
import { fakeExec, FAKE_LIST_EXTRA } from './test-support/fake-exec.js';
import { itemAt } from '../sync/test-support/item-at.js';

const LOC = { vault: 'V', item: 'Creds' };
const TITLE = 'Creds-tokens';

function content(overrides: Partial<TokenItemContent> = {}): TokenItemContent {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-19T10:00:00.000Z',
    oneZero: { 'OneZero-Alex': { otpLongTermToken: 'SECRET-TOKEN-7101', phone: '+15550001111' } },
    ...overrides,
  };
}

function listing(...items: Array<{ id: string; title: string }>): string {
  return JSON.stringify(items.map((i) => ({ ...i, ...FAKE_LIST_EXTRA })));
}

describe('tokenItemTitle and the field allow-list', () => {
  it('names the item after the credentials note', () => {
    expect(tokenItemTitle('YNAB-Sync-Credentials')).toBe('YNAB-Sync-Credentials-tokens');
  });

  it('holds only the OneZero token and phone', () => {
    expect(isTokenItemOneZeroField('otpLongTermToken')).toBe(true);
    expect(isTokenItemOneZeroField('phone')).toBe(true);
    for (const field of ['password', 'email', 'username', 'accessToken', '']) {
      expect(isTokenItemOneZeroField(field)).toBe(false);
    }
  });
});

describe('parseTokenItem and serializeTokenItem', () => {
  it('round-trips', () => {
    const c = content();
    expect(parseTokenItem(serializeTokenItem(c), TITLE)).toEqual(c);
  });

  it('writes only the known fields, whatever the object carries', () => {
    const c = content();
    const entry = itemAt(Object.values(c.oneZero), 0);
    Object.assign(entry, { password: 'SECRET-PASSWORD' });
    Object.assign(c, { banks: { x: 'SECRET-BANK' } });

    const json = serializeTokenItem(c);

    expect(json).not.toContain('SECRET-PASSWORD');
    expect(json).not.toContain('SECRET-BANK');
    expect(JSON.parse(json)).toEqual(content());
  });

  it('drops an empty value and an unknown field when reading', () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      updatedAt: 'T',
      oneZero: { A: { otpLongTermToken: '', phone: '+1', password: 'p' } },
    });
    expect(parseTokenItem(raw, TITLE).oneZero).toEqual({ A: { phone: '+1' } });
  });

  it.each([
    ['not JSON', 'nope', 'is not JSON'],
    ['not an object', '[1]', 'is not a JSON object'],
    ['another version', '{"schemaVersion":2,"updatedAt":"T","oneZero":{}}', 'schemaVersion'],
    ['no updatedAt', '{"schemaVersion":1,"oneZero":{}}', 'has no updatedAt'],
    ['no oneZero', '{"schemaVersion":1,"updatedAt":"T"}', 'has no oneZero object'],
    [
      'an entry that is not an object',
      '{"schemaVersion":1,"updatedAt":"T","oneZero":{"A":"SECRET-X"}}',
      'not an object',
    ],
    [
      'a non-string token',
      '{"schemaVersion":1,"updatedAt":"T","oneZero":{"A":{"otpLongTermToken":7}}}',
      'non-string "otpLongTermToken"',
    ],
  ])('refuses %s, naming the item and the fix, never a value', (_what, raw, detail) => {
    let caught: unknown;
    try {
      parseTokenItem(raw, TITLE);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialBundleParseError);
    const message = caught instanceof Error ? caught.message : '';
    expect(message).toContain(detail);
    expect(message).toContain(`Delete the "${TITLE}" item`);
    expect(message).not.toContain('SECRET');
  });
});

describe('readTokenItem', () => {
  it('reads the item by one op read', () => {
    const { exec, calls } = fakeExec([serializeTokenItem(content())]);

    expect(readTokenItem({ ...LOC, exec })).toEqual(content());
    expect(calls).toEqual([{ cmd: 'op', args: ['read', 'op://V/Creds-tokens/tokens'] }]);
  });

  it('defaults the vault and item like the note', () => {
    const { exec, calls } = fakeExec([serializeTokenItem(content())]);
    readTokenItem({ exec, vault: 'YNAB-Automation', item: 'YNAB-Sync-Credentials' });
    expect(itemAt(calls, 0).args).toEqual([
      'read',
      'op://YNAB-Automation/YNAB-Sync-Credentials-tokens/tokens',
    ]);
  });

  it.each([
    `[ERROR] "Creds-tokens" isn't an item in the "V" vault.`,
    `[ERROR] could not read secret: "tokens" isn't a field in this item`,
  ])('is null when the item or its field is missing: %s', (text) => {
    const { exec } = fakeExec([new Error(text)]);
    expect(readTokenItem({ ...LOC, exec })).toBeNull();
  });

  it('names a duplicate item', () => {
    const { exec } = fakeExec([new Error('More than one item matches "Creds-tokens".')]);
    expect(() => readTokenItem({ ...LOC, exec })).toThrow(
      new CredentialReadError(
        'Vault "V" has more than one item titled "Creds-tokens". Keep the one modified most ' +
          'recently, delete the others, then retry.'
      )
    );
  });

  it('says a timeout first, and where', () => {
    const { exec } = fakeExec([new OpTimeoutError(300)]);
    let caught: unknown;
    try {
      readTokenItem({ ...LOC, exec });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialReadError);
    expect(caught instanceof Error ? caught.message : '').toMatch(
      /^1Password did not answer within 0\.3 seconds.*\(The app was reading the "Creds-tokens" item in vault "V"\.\)$/
    );
  });

  it('any other failure is a read error naming the item', () => {
    const { exec } = fakeExec([new Error('account is locked')]);
    expect(() => readTokenItem({ ...LOC, exec })).toThrow(CredentialReadError);
    const again = fakeExec([new Error('account is locked')]);
    expect(() => readTokenItem({ ...LOC, exec: again.exec })).toThrow(
      /the "Creds-tokens" item's "tokens" field.*op error: account is locked/
    );
  });

  it('refuses an unsafe vault name before any op call', () => {
    const { exec, calls } = fakeExec([]);
    expect(() => readTokenItem({ vault: 'V/../x', item: 'Creds', exec })).toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('writeTokenItem', () => {
  it('creates the item when the vault has none, the value on stdin only', () => {
    const { exec, calls } = fakeExec([listing({ id: 'n1', title: 'Creds' }), '{}']);

    writeTokenItem(content(), { ...LOC, exec });

    expect(calls.map((c) => c.args)).toEqual([
      ['item', 'list', '--vault', 'V', '--format', 'json'],
      ['item', 'create', '--vault', 'V', '--template', '/dev/stdin'],
    ]);
    const sent = JSON.parse(itemAt(calls, 1).input ?? '') as {
      title: string;
      category: string;
      fields: Array<{ id: string; type: string; value: string }>;
    };
    expect(sent.title).toBe(TITLE);
    expect(sent.category).toBe('SECURE_NOTE');
    const tokens = sent.fields.find((f) => f.id === 'tokens');
    expect(tokens?.type).toBe('CONCEALED');
    expect(JSON.parse(tokens?.value ?? '')).toEqual(content());
    for (const c of calls) for (const a of c.args) expect(a).not.toContain('SECRET-TOKEN');
  });

  it('edits the one existing item in place, by its id, and never touches the note', () => {
    const existing = JSON.stringify({
      id: 't1',
      title: TITLE,
      fields: [{ id: 'tokens', label: 'tokens', type: 'CONCEALED', value: '{}' }],
    });
    const { exec, calls } = fakeExec([
      listing({ id: 'n1', title: 'Creds' }, { id: 't1', title: TITLE }),
      existing,
      '',
    ]);

    writeTokenItem(content(), { ...LOC, exec });

    expect(calls.map((c) => c.args)).toEqual([
      ['item', 'list', '--vault', 'V', '--format', 'json'],
      ['item', 'get', 't1', '--vault', 'V', '--format', 'json'],
      ['item', 'edit', 't1', '--vault', 'V', '--template', '/dev/stdin'],
    ]);
    const sent = JSON.parse(itemAt(calls, 2).input ?? '') as {
      fields: Array<{ id: string; value: string }>;
    };
    expect(JSON.parse(sent.fields.find((f) => f.id === 'tokens')?.value ?? '')).toEqual(content());
    for (const c of calls) {
      expect(c.args).not.toContain('n1');
      expect(c.args).not.toContain('Creds');
      expect(c.args).not.toContain('delete');
      for (const a of c.args) expect(a).not.toContain('SECRET-TOKEN');
    }
  });

  it('refuses two items of that title and changes nothing', () => {
    const { exec, calls } = fakeExec([
      listing({ id: 't1', title: TITLE }, { id: 't2', title: TITLE }),
    ]);

    expect(() => writeTokenItem(content(), { ...LOC, exec })).toThrow(
      'Vault "V" has 2 items titled "Creds-tokens"; nothing was saved.'
    );
    expect(calls).toHaveLength(1);
  });

  it('an empty item serializes with no logins', () => {
    const empty = emptyTokenItem(new Date('2026-12-19T00:00:00.000Z'));
    expect(JSON.parse(serializeTokenItem(empty))).toEqual({
      schemaVersion: 1,
      updatedAt: '2026-12-19T00:00:00.000Z',
      oneZero: {},
    });
  });
});
