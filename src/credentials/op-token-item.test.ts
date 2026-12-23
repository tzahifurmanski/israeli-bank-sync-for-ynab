import {
  isTokenItemOneZeroField,
  parseTokenItem,
  serializeTokenItem,
  tokenItemTitle,
  withOneZeroToken,
  writeTokenItem,
  type TokenItemContent,
} from './op-token-item.js';
import { CredentialBundleParseError } from './types.js';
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
  it('names the item after YNAB_SYNC_OP_ITEM', () => {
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

describe('withOneZeroToken', () => {
  const NOW = new Date('2027-01-02T00:00:00.000Z');

  it("replaces one login's token and keeps its phone and every other login", () => {
    const before = content({
      oneZero: {
        'OneZero-Alex': { otpLongTermToken: 'OLD', phone: '+15550001111' },
        'OneZero-Sam': { otpLongTermToken: 'SAM' },
      },
    });
    expect(withOneZeroToken(before, 'OneZero-Alex', { otpLongTermToken: 'NEW' }, NOW)).toEqual({
      schemaVersion: 1,
      updatedAt: NOW.toISOString(),
      oneZero: {
        'OneZero-Alex': { otpLongTermToken: 'NEW', phone: '+15550001111' },
        'OneZero-Sam': { otpLongTermToken: 'SAM' },
      },
    });
    expect(before.oneZero['OneZero-Alex']?.otpLongTermToken).toBe('OLD');
  });

  it('starts an item when nothing was saved yet', () => {
    expect(withOneZeroToken(null, 'OneZero', { otpLongTermToken: 'NEW' }, NOW)).toEqual({
      schemaVersion: 1,
      updatedAt: NOW.toISOString(),
      oneZero: { OneZero: { otpLongTermToken: 'NEW' } },
    });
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
});
