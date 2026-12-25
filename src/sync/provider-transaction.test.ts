import { normalizeProviderTransaction } from './provider-transaction.js';
import { toYnabTransactions } from './ynab-payloads.js';

const base = {
  date: '2026-12-09T22:00:00.000Z',
  chargedAmount: -42.5,
  description: 'Corner Cafe',
  identifier: '7101',
};

describe('normalizeProviderTransaction — pending status', () => {
  it('marks a pending row pending', () => {
    expect(normalizeProviderTransaction({ ...base, status: 'pending' }).pending).toBe(true);
  });

  it('leaves a completed row unmarked', () => {
    expect('pending' in normalizeProviderTransaction({ ...base, status: 'completed' })).toBe(false);
    expect('pending' in normalizeProviderTransaction(base)).toBe(false);
  });

  it('keeps the import id unchanged for a pending row', () => {
    const ids = [undefined, 'pending'].map((status) => {
      const tx = normalizeProviderTransaction(status ? { ...base, status } : base);
      const [out] = toYnabTransactions(
        [{ transaction: tx, categoryId: 'cat-1' }],
        'acct-1',
        'hapoalim'
      );
      return out?.import_id;
    });
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
  });
});

describe('normalizeProviderTransaction — billing date', () => {
  const posted = { ...base, processedDate: '2027-01-14T22:00:00.000Z' };

  it('sets the Israel date of processedDate when asked, from a local-midnight and a UTC-midnight instant', () => {
    expect(normalizeProviderTransaction({ ...posted, billingDateFrom: true }).billingDate).toBe(
      '2027-01-15'
    );
    expect(
      normalizeProviderTransaction({
        ...base,
        processedDate: new Date('2027-01-15').toISOString(),
        billingDateFrom: true,
      }).billingDate
    ).toBe('2027-01-15');
  });

  it('sets nothing without the flag, so a sync row has no billingDate key', () => {
    expect('billingDate' in normalizeProviderTransaction(posted)).toBe(false);
  });

  it('gives a pending row none, and a row with no usable processedDate none', () => {
    expect(
      'billingDate' in
        normalizeProviderTransaction({ ...posted, status: 'pending', billingDateFrom: true })
    ).toBe(false);
    expect('billingDate' in normalizeProviderTransaction({ ...base, billingDateFrom: true })).toBe(
      false
    );
    expect(
      'billingDate' in
        normalizeProviderTransaction({ ...base, processedDate: 'soon', billingDateFrom: true })
    ).toBe(false);
  });

  it('never changes the import id', () => {
    const idOf = (flag: boolean): string | undefined => {
      const tx = normalizeProviderTransaction({ ...posted, billingDateFrom: flag });
      return toYnabTransactions([{ transaction: tx, categoryId: 'cat-1' }], 'acct-1', 'isracard')[0]
        ?.import_id;
    };
    expect(idOf(true)).toBeDefined();
    expect(idOf(true)).toBe(idOf(false));
  });
});

describe('normalizeProviderTransaction — original currency, amount and instalments', () => {
  it('carries originalAmount, originalCurrency and installments when present', () => {
    const tx = normalizeProviderTransaction({
      ...base,
      chargedAmount: -146.8,
      originalAmount: -40,
      originalCurrency: 'USD',
      type: 'installments',
      installments: { number: 4, total: 12 },
    });
    expect(tx.originalAmount).toBe(-40);
    expect(tx.originalCurrency).toBe('USD');
    expect(tx.installments).toEqual({ number: 4, total: 12 });
  });

  it('omits invalid or missing originalAmount, originalCurrency and installments', () => {
    const tx = normalizeProviderTransaction({
      ...base,
      originalAmount: Number.NaN,
      originalCurrency: '   ',
      installments: { number: 0, total: 12 },
    });
    expect('originalAmount' in tx).toBe(false);
    expect('originalCurrency' in tx).toBe(false);
    expect('installments' in tx).toBe(false);
  });

  it('never changes the import_id when originalAmount, originalCurrency or installments are set', () => {
    const plain = normalizeProviderTransaction(base);
    const enriched = normalizeProviderTransaction({
      ...base,
      originalAmount: -10,
      originalCurrency: 'USD',
      type: 'installments',
      installments: { number: 4, total: 12 },
    });
    const [plainOut] = toYnabTransactions(
      [{ transaction: plain, categoryId: 'cat-1' }],
      'acct-1',
      'max'
    );
    const [enrichedOut] = toYnabTransactions(
      [{ transaction: enriched, categoryId: 'cat-1' }],
      'acct-1',
      'max'
    );
    expect(plainOut?.import_id).toBeDefined();
    expect(enrichedOut?.import_id).toBe(plainOut?.import_id);
  });
});
