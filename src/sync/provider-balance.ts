/**
 * What a provider's reported balance means for reconciliation. Pure.
 *
 * The scrapers' `balance` is not the same thing everywhere: a bank gives the account's current
 * balance and Max the credit used; Isracard, Amex and Visa Cal are reconciled by the card's bill
 * (`bill`, decision 0163), which `provider-bills.ts` reads. The library already signs card debt
 * negative, which matches YNAB's credit-card cleared balance, so every provider maps through
 * `toMilliunits` alone.
 */
import { toMilliunits } from './milliunits.js';
import { parseProviderDate } from './provider-transaction.js';
import type { SyncProvider } from './sync-providers.js';

export type BalanceBasis = 'bankBalance' | 'bill' | 'creditUsed';

export interface ProviderBalance {
  basis: BalanceBasis;
  /** What YNAB's cleared_balance must equal, milliunits; null when the provider gave none. */
  expectedClearedMilli: number | null;
  /** The provider's own "as of" date (YYYY-MM-DD, Israel), when it gave one. */
  balanceDate: string | null;
}

export const BALANCE_BASIS: Readonly<Record<SyncProvider, BalanceBasis>> = {
  hapoalim: 'bankBalance',
  oneZero: 'bankBalance',
  visaCal: 'bill',
  max: 'creditUsed',
  isracard: 'bill',
  amex: 'bill',
};

export function providerBalance(
  provider: SyncProvider,
  raw: { balance?: number | undefined; balanceDate?: string | undefined }
): ProviderBalance {
  const { balance, balanceDate } = raw;
  let date: string | null = null;
  if (balanceDate !== undefined) {
    try {
      date = parseProviderDate(balanceDate);
    } catch {
      // silent-ok: the balance is compared without its date.
      date = null;
    }
  }
  return {
    basis: BALANCE_BASIS[provider],
    expectedClearedMilli:
      typeof balance === 'number' && Number.isFinite(balance) ? toMilliunits(balance) : null,
    balanceDate: date,
  };
}
