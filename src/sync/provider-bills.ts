/**
 * A card's bills and off-cycle debits as the scraper reports them, parsed (decision 0163). Pure.
 *
 * The scraper hands over raw sums (a number or a text such as `'1,234.50'`) and ISO instants that
 * are UTC midnight (Visa Cal) or the host's local midnight (Isracard, Amex). Every date becomes
 * its Israel `YYYY-MM-DD` through `parseProviderDate`, and every sum a number in the shekel (never
 * milliunits: that conversion is `toMilliunits`, where the sum is used). An entry that does not
 * parse is dropped, never guessed.
 */
import { parseProviderDate } from './provider-transaction.js';
import type { SyncProvider } from './sync-providers.js';

/** One bill of a card: the day it is charged to the bank account, and its sums. */
export interface ProviderBill {
  /** The Israel date the bill is charged (YYYY-MM-DD). */
  billingDate: string;
  shekel: number;
  dollar: number;
  euro: number;
}

/** A charge debited to the bank account outside the monthly bill (Isracard and Amex only). */
export interface ProviderOffCycleDebit {
  /** The Israel date of the bank debit (YYYY-MM-DD). */
  date: string;
  /** In the shekel, always positive. */
  shekel: number;
}

/** The providers whose card company reports off-cycle debits. Visa Cal has none. */
export const OFF_CYCLE_PROVIDERS: ReadonlySet<SyncProvider> = new Set<SyncProvider>([
  'isracard',
  'amex',
]);

/** A plain decimal, its thousands grouped by commas or not grouped at all. */
const DECIMAL = /^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/;

/**
 * A sum as a finite number, from a number or a plain decimal text such as `'1,234.50'`. Any other
 * text (hex, an exponent, a stray comma, a sign other than `-`) is no sum, never guessed.
 */
function parseSum(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!DECIMAL.test(text)) return null;
  const value = Number(text.replace(/,/g, ''));
  return Number.isFinite(value) ? value : null;
}

/** An ISO instant as its Israel date; null when it does not parse. */
function parseDay(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    return parseProviderDate(raw);
  } catch {
    // silent-ok: the caller counts what could not be read (`bank.entries_dropped`).
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * The bills of one card. An entry whose date or shekel sum does not parse is dropped; a missing
 * dollar or euro sum is 0. A non-array gives `[]`.
 */
export function parseBills(raw: unknown): ProviderBill[] {
  if (!Array.isArray(raw)) return [];
  const bills: ProviderBill[] = [];
  for (const entry of raw as unknown[]) {
    if (!isRecord(entry)) continue;
    const billingDate = parseDay(entry['billingDate']);
    const shekel = parseSum(entry['shekel']);
    if (billingDate === null || shekel === null) continue;
    bills.push({
      billingDate,
      shekel,
      dollar: parseSum(entry['dollar']) ?? 0,
      euro: parseSum(entry['euro']) ?? 0,
    });
  }
  return bills;
}

/**
 * The off-cycle debits of one card. An entry whose date or sum does not parse, or whose sum is
 * not above zero, is dropped. A non-array gives `[]`.
 */
export function parseOffCycleDebits(raw: unknown): ProviderOffCycleDebit[] {
  if (!Array.isArray(raw)) return [];
  const debits: ProviderOffCycleDebit[] = [];
  for (const entry of raw as unknown[]) {
    if (!isRecord(entry)) continue;
    const date = parseDay(entry['date']);
    const shekel = parseSum(entry['shekel']);
    if (date === null || shekel === null || shekel <= 0) continue;
    debits.push({ date, shekel });
  }
  return debits;
}
