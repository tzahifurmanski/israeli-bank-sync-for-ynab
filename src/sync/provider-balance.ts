/**
 * What a provider's reported balance means for reconciliation. Pure.
 *
 * The scrapers' `balance` is not the same thing everywhere: a bank gives the account's current
 * balance, Visa Cal the next charge, Max the credit used, and Isracard/Amex the card-list
 * figure. The library already signs card debt negative, which matches YNAB's credit-card
 * cleared balance, so every provider maps through `toMilliunits` alone. A check reads all six,
 * the card-list figure included (the patched library fetches it for a check only).
 */
import { toMilliunits } from './milliunits.js';
import { parseProviderDate } from './provider-transaction.js';
import type { SyncProvider } from './sync-providers.js';

export type BalanceBasis = 'bankBalance' | 'nextCharge' | 'creditUsed' | 'cardList';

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
  visaCal: 'nextCharge',
  max: 'creditUsed',
  isracard: 'cardList',
  amex: 'cardList',
};

export function providerBalance(
  provider: SyncProvider,
  raw: { balance?: number | undefined; balanceDate?: string | undefined }
): ProviderBalance {
  const { balance, balanceDate } = raw;
  let date: string | null = null;
  // Isracard's date is the next billing date, not an "as of": the card list gives none.
  if (balanceDate !== undefined && BALANCE_BASIS[provider] !== 'cardList') {
    try {
      date = parseProviderDate(balanceDate);
    } catch {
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
