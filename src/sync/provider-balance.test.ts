import { BALANCE_BASIS, providerBalance } from './provider-balance.js';
import { SYNC_PROVIDERS } from './sync-providers.js';

describe('providerBalance', () => {
  it('maps each provider to its basis', () => {
    expect(BALANCE_BASIS).toEqual({
      hapoalim: 'bankBalance',
      oneZero: 'bankBalance',
      visaCal: 'bill',
      max: 'creditUsed',
      isracard: 'bill',
      amex: 'bill',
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
});

describe('providerBalance with a bill basis', () => {
  it('keeps the balance exactly as before, and only the label is the bill', () => {
    expect(providerBalance('visaCal', { balance: -250.5 })).toMatchObject({
      basis: 'bill',
      expectedClearedMilli: -250_500,
    });
    expect(providerBalance('isracard', {}).expectedClearedMilli).toBeNull();
  });
});
