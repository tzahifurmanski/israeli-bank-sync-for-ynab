import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  closeNames,
  indexAccounts,
  lookupTarget,
  normalizeAccountName,
  type TargetAccount,
} from './account-names.js';

const acct = (id: string, name: string, over: Partial<TargetAccount> = {}): TargetAccount => ({
  id,
  name,
  transfer_payee_id: `tp-${id}`,
  deleted: false,
  closed: false,
  ...over,
});

describe('normalizeAccountName', () => {
  it('collapses a double space', () => {
    expect(normalizeAccountName('Isracard - 7105  (A)')).toBe('Isracard - 7105 (A)');
  });
  it('trims leading and trailing space', () => {
    expect(normalizeAccountName('  Cash (Wallet) ')).toBe('Cash (Wallet)');
  });
  it('treats a non-breaking space as a space', () => {
    expect(normalizeAccountName('Cash (Wallet)')).toBe('Cash (Wallet)');
    expect(normalizeAccountName('Cash   (Wallet)')).toBe('Cash (Wallet)');
  });
  it('applies Unicode NFC to Hebrew and Latin text alike', () => {
    // The Hebrew presentation form U+FB2A (shin with shin dot) becomes the letter + point pair.
    expect(normalizeAccountName('קופה שׁ')).toBe('קופה שׁ');
    // Latin e + combining acute composes to one code point.
    expect(normalizeAccountName('Café')).toBe('Café');
  });
  it('does not fold case, punctuation or the suffix', () => {
    expect(normalizeAccountName('cash (wallet)')).not.toBe(normalizeAccountName('Cash (Wallet)'));
    expect(normalizeAccountName('X (S)')).not.toBe(normalizeAccountName('X (A)'));
  });
});

describe('lookupTarget', () => {
  const index = indexAccounts([
    acct('1', 'Isracard - 7105 (A)'),
    acct('2', 'Cash (Wallet)'),
    acct('3', 'Max - 7101 (A)', { closed: true }),
    acct('4', 'Gone', { deleted: true }),
  ]);

  it('resolves an exact name and marks it exact', () => {
    expect(lookupTarget('Cash (Wallet)', index)).toMatchObject({
      status: 'resolved',
      exact: true,
      target: { accountId: '2', transferPayeeId: 'tp-2', name: 'Cash (Wallet)' },
    });
  });
  it('resolves a double space, trailing space and NBSP in the rule, marked not exact', () => {
    for (const name of ['Isracard - 7105  (A)', 'Isracard - 7105 (A) ', 'Isracard - 7105 (A)']) {
      expect(lookupTarget(name, index)).toMatchObject({
        status: 'resolved',
        exact: false,
        target: { accountId: '1', name: 'Isracard - 7105 (A)' },
      });
    }
  });
  it('resolves when the BUDGET side carries the stray whitespace', () => {
    const budget = indexAccounts([acct('1', 'Isracard - 7105  (A)')]);
    expect(lookupTarget('Isracard - 7105 (A)', budget)).toMatchObject({
      status: 'resolved',
      target: { accountId: '1', name: 'Isracard - 7105  (A)' },
    });
  });
  it('resolves NFD against NFC Hebrew names on either side', () => {
    // Hebrew letters with points never compose, so NFC and NFD differ only through the
    // presentation forms (U+FB2A) and the canonical ordering of the points.
    const presentation = 'קופה שׁ';
    const decomposed = 'קופה שׁ';
    expect(presentation).not.toBe(decomposed);
    expect(lookupTarget(presentation, indexAccounts([acct('1', decomposed)])).status).toBe(
      'resolved'
    );
    expect(lookupTarget(decomposed, indexAccounts([acct('1', presentation)])).status).toBe(
      'resolved'
    );
    const unordered = 'שּׁ'; // shin dot before dagesh: not canonical order
    const ordered = 'שּׁ';
    expect(unordered).not.toBe(ordered);
    expect(lookupTarget(unordered, indexAccounts([acct('1', ordered)])).status).toBe('resolved');
  });
  it('a real rename still misses: suffix, case and a different name', () => {
    expect(lookupTarget('Isracard - 7105 (S)', index)).toEqual({
      status: 'missing',
      closed: false,
    });
    expect(lookupTarget('isracard - 7105 (A)', index)).toEqual({
      status: 'missing',
      closed: false,
    });
    expect(lookupTarget('Isracard - 7106 (A)', index)).toEqual({
      status: 'missing',
      closed: false,
    });
  });
  it('a closed account misses and says closed; a deleted one is just missing', () => {
    expect(lookupTarget('Max - 7101  (A)', index)).toEqual({ status: 'missing', closed: true });
    expect(lookupTarget('Gone', index)).toEqual({ status: 'missing', closed: false });
  });
  it('two open accounts with the same normalised name are AMBIGUOUS, even for an exact rule', () => {
    const budget = indexAccounts([acct('1', 'Cash (Wallet)'), acct('2', 'Cash (Wallet) ')]);
    for (const name of ['Cash (Wallet)', 'Cash  (Wallet)']) {
      expect(lookupTarget(name, budget)).toEqual({
        status: 'ambiguous',
        names: ['Cash (Wallet)', 'Cash (Wallet) '],
      });
    }
  });
  it('a closed twin does not make an open name ambiguous', () => {
    const budget = indexAccounts([
      acct('1', 'Cash (Wallet)'),
      acct('2', 'Cash  (Wallet)', { closed: true }),
    ]);
    expect(lookupTarget('Cash (Wallet)', budget).status).toBe('resolved');
  });
});

describe('closeNames', () => {
  const index = indexAccounts([
    acct('1', 'Isracard - 7105 (A)'),
    acct('2', 'Cash (Wallet)'),
    acct('3', 'Checking - Poalim'),
  ]);
  it('lists names that differ by suffix or case only', () => {
    expect(closeNames('Isracard - 7105 (S)', index)).toEqual(['Isracard - 7105 (A)']);
    expect(closeNames('isracard - 7105', index)).toEqual(['Isracard - 7105 (A)']);
  });
  it('lists nothing for an unrelated name or an empty one', () => {
    expect(closeNames('Brokerage', index)).toEqual([]);
    expect(closeNames('   ', index)).toEqual([]);
  });

  it('never offers an account whose name is only a bracketed suffix', () => {
    // Its base name is empty, and every string includes the empty string.
    const odd = indexAccounts([
      { id: 'a1', name: '(A)', transfer_payee_id: 'p1', deleted: false, closed: false },
      { id: 'a2', name: 'Max - 7101 (A)', transfer_payee_id: 'p2', deleted: false, closed: false },
    ]);
    expect(closeNames('Max - 7101 (S)', odd)).toEqual(['Max - 7101 (A)']);
    expect(closeNames('Savings', odd)).toEqual([]);
  });
  it('honours the limit', () => {
    const many = indexAccounts([
      acct('1', 'Card A (A)'),
      acct('2', 'Card A (S)'),
      acct('3', 'Card A'),
    ]);
    expect(closeNames('Card A', many, 2)).toHaveLength(2);
  });
});

// A rule's target name must only meet the budget's account names through `lookupTarget`.
// Comparing raw names (a Map keyed by `name`, `.has(targetAccount)`, `=== targetAccount`) brings
// the byte-exact fragility back.
describe('no site compares a raw target name', () => {
  const root = process.cwd(); // the repo root, as in docs-guards.test.ts
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);
      if (entry === 'node_modules' || entry === '.next' || entry === 'dist') return [];
      if (statSync(full).isDirectory()) return walk(full);
      return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
    });
  const files = [
    ...walk(path.join(root, 'src')),
    ...walk(path.join(root, 'scripts')),
    ...walk(path.join(root, 'web/src')),
  ].filter((f) => !f.includes('/test-support/') && !f.endsWith('account-names.ts'));

  const forbidden: Array<[string, RegExp]> = [
    ['a lookup keyed by a target name', /\.(has|get)\(\s*[\w.?]*[tT]argetAccount\b/],
    [
      'an equality on a target name',
      /(===|!==)\s*[\w.?]*[tT]argetAccount\b|\b[\w.?]*[tT]argetAccount\s*(===|!==)/,
    ],
    ['a map or set keyed by an account name', /new (Map|Set)\([^)]*\.name\b/],
    ['an account-name map entry', /\[\s*\w+\.name\s*,\s*\{\s*accountId/],
  ];

  it('scans a plausible number of files', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it.each(forbidden)('has no %s', (_label, re) => {
    const hits = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .map((line, i) => ({ i: i + 1, line }))
        .filter(
          ({ line }) =>
            re.test(line) && !line.trim().startsWith('//') && !line.trim().startsWith('*')
        )
        .map(({ i }) => `${path.relative(root, f)}:${i}`)
    );
    expect(hits).toEqual([]);
  });

  it('the guard itself catches a raw comparison', () => {
    const [, re] = forbidden[0] as [string, RegExp];
    expect(re.test('if (transferTargets.has(ref.targetAccount)) continue;')).toBe(true);
  });
});
