import { BALANCE_BASIS, providerBalance } from './provider-balance.js';
import { SYNC_PROVIDERS } from './sync-providers.js';

describe('providerBalance', () => {
  it('maps each provider to its basis', () => {
    expect(BALANCE_BASIS).toEqual({
      hapoalim: 'bankBalance',
      oneZero: 'bankBalance',
      visaCal: 'nextCharge',
      max: 'creditUsed',
      isracard: 'cardList',
      amex: 'cardList',
    });
    expect(Object.keys(BALANCE_BASIS).sort()).toEqual([...SYNC_PROVIDERS].sort());
  });

  it('converts a float balance exactly', () => {
    expect(providerBalance('max', { balance: -1234.5600000001 }).expectedClearedMilli).toBe(
      -1234560
    );
  });

  it('keeps a zero balance', () => {
    expect(providerBalance('oneZero', { balance: 0 }).expectedClearedMilli).toBe(0);
  });

  it('has no balance when the provider gave none', () => {
    expect(providerBalance('hapoalim', {}).expectedClearedMilli).toBeNull();
    expect(providerBalance('hapoalim', { balance: Number.NaN }).expectedClearedMilli).toBeNull();
  });

  it('reads the balance date in Israel time', () => {
    expect(
      providerBalance('hapoalim', { balance: 1, balanceDate: '2026-12-09T22:00:00.000Z' })
    ).toMatchObject({ basis: 'bankBalance', balanceDate: '2026-12-10' });
  });

  it('gives no date for an absent or unparsable one', () => {
    expect(providerBalance('hapoalim', { balance: 1 }).balanceDate).toBeNull();
    expect(providerBalance('hapoalim', { balance: 1, balanceDate: 'soon' }).balanceDate).toBeNull();
  });

  it('a cardList balance has no balanceDate', () => {
    // Isracard's date is the next billing date, not an "as of".
    expect(
      providerBalance('isracard', { balance: 1, balanceDate: '2026-12-10T00:00:00.000Z' })
    ).toMatchObject({ basis: 'cardList', balanceDate: null });
    expect(
      providerBalance('amex', { balance: 1, balanceDate: '2026-12-10T00:00:00.000Z' }).balanceDate
    ).toBeNull();
  });

  it('an Isracard card-list balance of -1234.5 expects -1234500', () => {
    expect(providerBalance('isracard', { balance: -1234.5 }).expectedClearedMilli).toBe(-1_234_500);
  });
});
