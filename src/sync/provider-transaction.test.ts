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
