import type { ProviderBill, ProviderOffCycleDebit } from '../provider-bills.js';

/**
 * Test-Data-Builder for one parsed card bill (`parseBills`' output shape): a shekel-only bill of
 * ₪100 charged on 10 December 2026. Every field is overridable; nothing is derived.
 */
export function providerBill(overrides: Partial<ProviderBill> = {}): ProviderBill {
  return {
    billingDate: '2026-12-10',
    shekel: 100,
    dollar: 0,
    euro: 0,
    ...overrides,
  };
}

/**
 * Test-Data-Builder for one parsed off-cycle debit (`parseOffCycleDebits`' output shape): ₪500
 * debited to the bank on 15 December 2026.
 */
export function offCycleDebit(
  overrides: Partial<ProviderOffCycleDebit> = {}
): ProviderOffCycleDebit {
  return {
    date: '2026-12-15',
    shekel: 500,
    ...overrides,
  };
}
