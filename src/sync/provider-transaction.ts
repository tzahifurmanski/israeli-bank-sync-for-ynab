/**
 * A scraper's raw row as a `ProviderTransaction`: its Israel calendar date
 * (`parseProviderDate`) and the normalised shape the pipeline works on
 * (`normalizeProviderTransaction`). Pure; reaches client bundles through `matcher.ts` (alias in
 * `web/next.config.ts`).
 */
import { israelYmd } from './calendar.js';
import { toMilliunits } from './milliunits.js';
import { isShekelCurrency } from './money-format.js';
import type { ProviderTransaction } from './types.js';

/**
 * The Israel calendar date (`YYYY-MM-DD`) of a provider's ISO instant.
 *
 * The scrapers build each `date` as `moment(<bank date>).toISOString()` — LOCAL midnight of
 * the machine running the scrape — so on an Israel-time host a transaction dated May 10 arrives
 * as `2026-05-09T21:00:00.000Z` in summer (+3h) and `…T22:00:00.000Z` in winter (+2h). Only a
 * real wall-clock conversion recovers May 10 in both seasons (the hardcoded +2h this
 * replaced dated every summer row one day early).
 */
export function parseProviderDate(isoDate: string): string {
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) throw new Error(`Invalid date: ${isoDate}`);
  return israelYmd(ms);
}

/**
 * Normalize raw provider transaction to our standard format
 */
export function normalizeProviderTransaction(raw: {
  date: string;
  chargedAmount: number;
  description: string;
  memo?: string;
  identifier?: string | number;
  type?: string;
  category?: string;
  status?: string;
  /** The scraper's `processedDate` (ISO instant): the row's billing day, read when asked. */
  processedDate?: string;
  /** Set `billingDate` from `processedDate`; only a bill-basis card's `keepAllRows` fetch asks. */
  billingDateFrom?: boolean;
  originalAmount?: number;
  originalCurrency?: string;
  chargedCurrency?: string;
  installments?: { number: number; total: number };
}): ProviderTransaction {
  // Fix corrupted Hebrew gershayim: bank scrapers often return בע?מ instead of בע"מ
  const description = raw.description.replace(/בע\?מ/g, 'בע"מ');
  const result: ProviderTransaction = {
    date: parseProviderDate(raw.date),
    amount: raw.chargedAmount,
    description,
    type: raw.type === 'installments' ? 'installments' : 'normal',
  };
  if (raw.identifier != null) {
    result.identifier = String(raw.identifier);
  }
  if (raw.memo) {
    result.memo = raw.memo;
  }
  if (raw.category) {
    result.providerCategory = raw.category;
  }
  if (raw.originalAmount !== undefined && Number.isFinite(raw.originalAmount)) {
    const currency = raw.originalCurrency?.trim();
    const chargedCurrency = raw.chargedCurrency?.trim();
    const sameCurrency =
      currency === undefined || currency === ''
        ? true
        : chargedCurrency !== undefined && chargedCurrency !== ''
          ? currency.toUpperCase() === chargedCurrency.toUpperCase()
          : isShekelCurrency(currency);
    const sameAmount = toMilliunits(raw.originalAmount) === toMilliunits(raw.chargedAmount);
    if (!sameCurrency || !sameAmount) {
      result.originalAmount = raw.originalAmount;
      if (currency) {
        result.originalCurrency = currency;
      }
    }
  }
  if (
    raw.installments !== undefined &&
    Number.isInteger(raw.installments.number) &&
    Number.isInteger(raw.installments.total) &&
    raw.installments.number > 0 &&
    raw.installments.total > 0
  ) {
    result.installments = { number: raw.installments.number, total: raw.installments.total };
  }
  if (raw.status === 'pending') {
    result.pending = true;
  } else if (raw.billingDateFrom === true && raw.processedDate !== undefined) {
    // A pending row has no billing day yet. A date that does not parse leaves the row without one.
    try {
      result.billingDate = parseProviderDate(raw.processedDate);
    } catch {
      // silent-ok: the caller counts the rows left without one (`bank.entries_dropped`).
    }
  }
  return result;
}
