/**
 * Amounts as text (DECISIONS #136): the ONE module that turns a milliunit amount into
 * what a screen shows, and reads an amount a person typed back into milliunits.
 *
 * Before it, the review grid, the pending-update row, the existing-split panel, the ignored rows,
 * the import footer and dialog, the split editor and the amount box each made their own text,
 * with `toLocaleString`, `toFixed` or a template, and rounded in two ways. Now every site calls
 * this module, and `web/src/lib/amount-text-coverage.test.ts` fails on a new hand-made one.
 *
 * THE FORMAT the screens use (unchanged): grouped thousands with commas, a point, two decimals
 * (`1,234.50`). A display amount leads with its sign, U+2212 for an outflow and `+` for an
 * inflow, then the shekel sign (`−₪1,234.50`); zero has no sign (`₪0.00`). The amount box edits
 * plain text instead: an ASCII minus, no grouping and no shekel sign (`-1234.50`).
 *
 * EXACT ARITHMETIC. Input is milliunits, an integer, and the text is built from whole agorot
 * (10 milliunits) with integer arithmetic, rounded half away from zero as `toMilliunits` rounds,
 * so the sign and the digits always agree and no locale data is involved. For every whole-agora
 * amount the result is byte-identical to the old `toLocaleString('en-IL')` text; see the
 * decision for the two half-agora cases that changed. A value that is not a finite amount, or
 * one past 2^53 agorot, keeps the old locale path, so it prints as it always did.
 *
 * RTL. The text holds only digits, `,`, `.`, `₪` and the sign: no letter, no bidi control, no
 * right-to-left character. Every site renders it inside a `dir="ltr"` element, which then shows
 * it as written beside Hebrew payees.
 *
 * Pure. Its one import, `milliunits.ts`, has its `.js` alias in `web/next.config.ts`, so it
 * reaches client bundles.
 */

import { toMilliunits } from './milliunits.js';
import type { ProviderTransaction } from './types.js';

export type AmountTone = 'in' | 'out' | 'zero';

export interface FormattedAmount {
  /** The size only: grouped, two decimals, no sign, no currency (`1,234.50`). */
  magnitude: string;
  /** `+` for an inflow, U+2212 `−` for an outflow, `` for zero, decided on whole agorot. */
  sign: '+' | '−' | '';
  /** What a screen shows: the sign, the shekel sign, the magnitude (`−₪1,234.50`). */
  text: string;
  /** The direction a cell colours by (inflow green, outflow neutral ink). */
  tone: AmountTone;
}

const SHEKEL_SIGN = '₪';
const MINUS_SIGN = '−';

/** Whole agorot, half away from zero (`Math.round` alone would round −x.5 toward +∞). */
function toAgorot(milli: number): number {
  const agorot = Math.round(Math.abs(milli) / 10);
  return milli < 0 && agorot !== 0 ? -agorot : agorot;
}

/** `1234567` -> `1,234,567`. */
function groupThousands(whole: number): string {
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The magnitude of whole agorot (`123450` -> `1,234.50`), or the old locale text past 2^53. */
function magnitudeOf(agorot: number, milli: number): string {
  const size = Math.abs(agorot);
  if (!Number.isSafeInteger(size)) {
    return Math.abs(milli / 1000).toLocaleString('en-IL', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  return `${groupThousands(Math.floor(size / 100))}.${String(size % 100).padStart(2, '0')}`;
}

/** Milliunits rounded to whole agorot (a multiple of 10), half away from zero; never `-0`. */
export function roundToAgora(milli: number): number {
  const agorot = toAgorot(milli);
  return agorot === 0 ? 0 : agorot * 10;
}

/** A signed amount's display text and its parts: `−₪42.50`, `+₪120.00`, `₪0.00`. */
export function formatAmount(milli: number): FormattedAmount {
  const agorot = Number.isFinite(milli) ? toAgorot(milli) : milli;
  const magnitude = magnitudeOf(agorot, milli);
  if (agorot > 0) return { magnitude, sign: '+', text: `+${SHEKEL_SIGN}${magnitude}`, tone: 'in' };
  if (agorot < 0) {
    return {
      magnitude,
      sign: MINUS_SIGN,
      text: `${MINUS_SIGN}${SHEKEL_SIGN}${magnitude}`,
      tone: 'out',
    };
  }
  return { magnitude, sign: '', text: `${SHEKEL_SIGN}${magnitude}`, tone: 'zero' };
}

/** An amount's size with the shekel sign and no direction (`₪412.36`), for text that says it. */
export function formatShekels(milli: number): string {
  return `${SHEKEL_SIGN}${formatAmount(milli).magnitude}`;
}

/**
 * The amount box's editable text: an ASCII minus, no grouping, no shekel sign (`-1234.50`), so
 * what it shows is what `parseAmountText` reads back. Empty for no amount.
 */
export function formatAmountForInput(milli: number | null): string {
  if (milli === null) return '';
  if (!Number.isFinite(milli)) return (milli / 1000).toFixed(2); // as it always printed
  const agorot = toAgorot(milli);
  const size = Math.abs(agorot);
  const text = `${Math.floor(size / 100)}.${String(size % 100).padStart(2, '0')}`;
  return agorot < 0 ? `-${text}` : text;
}

/**
 * Milliunits from what a person typed or pasted, or `null` when it is not an amount (empty, a
 * bare sign, letters). It strips what the display adds (the shekel sign, the thousands commas,
 * spaces) and reads both the ASCII `-` and U+2212, so a shown amount pasted back still parses.
 * Converts through `toMilliunits`, never `Number(x) * 1000`, which adds float noise
 * (`parseFloat('20.09') * 1000 === 20089.999999999996`).
 */
export function parseAmountText(raw: string): number | null {
  const cleaned = raw.replace(/[₪\s]/g, '').replace(/,/g, '').replace(/−/g, '-');
  if (cleaned === '') return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;
  return toMilliunits(value);
}

const SHEKEL_CURRENCIES = new Set(['ILS', 'NIS', '₪', 'ש"ח']);

/** True when `currency` is shekels (or absent, which defaults to the account's currency). */
export function isShekelCurrency(currency: string | undefined): boolean {
  if (!currency) return true;
  const trimmed = currency.trim();
  return SHEKEL_CURRENCIES.has(trimmed) || SHEKEL_CURRENCIES.has(trimmed.toUpperCase());
}

/**
 * An original-currency amount's size with its currency code (`USD 40.00`, or `₪1,200.00` for
 * shekels), formatted through `formatAmount`'s exact agorot arithmetic.
 */
export function formatOriginalAmount(milli: number, currency: string): string {
  const trimmed = currency.trim();
  if (isShekelCurrency(trimmed)) return formatShekels(milli);
  return `${trimmed} ${formatAmount(milli).magnitude}`;
}

/** Format an instalment position (`4 of 12`), or `null` when not a valid instalment. */
export function formatInstallmentLabel(
  installments: { number: number; total: number } | undefined
): string | null {
  if (
    !installments ||
    !Number.isInteger(installments.number) ||
    !Number.isInteger(installments.total) ||
    installments.number <= 0 ||
    installments.total <= 0
  ) {
    return null;
  }
  return `${installments.number} of ${installments.total}`;
}

export interface TransactionDetails {
  originalAmountText: string | null;
  installmentText: string | null;
  detailText: string | null;
}

/**
 * Display strings for a transaction's original currency/amount (only when it differs from the
 * charged amount) and its instalment position (`4 of 12`).
 */
export function formatTransactionDetails(
  tx: Pick<ProviderTransaction, 'amount' | 'originalAmount' | 'originalCurrency' | 'installments'>
): TransactionDetails {
  let originalAmountText: string | null = null;
  if (
    tx.originalAmount !== undefined &&
    Number.isFinite(tx.originalAmount) &&
    tx.originalCurrency !== undefined &&
    tx.originalCurrency.trim() !== ''
  ) {
    const origMilli = toMilliunits(tx.originalAmount);
    const chargedMilli = toMilliunits(tx.amount);
    if (!isShekelCurrency(tx.originalCurrency) || origMilli !== chargedMilli) {
      originalAmountText = formatOriginalAmount(origMilli, tx.originalCurrency);
    }
  }
  const installmentText = formatInstallmentLabel(tx.installments);
  const parts = [originalAmountText, installmentText].filter((p): p is string => p !== null);
  return {
    originalAmountText,
    installmentText,
    detailText: parts.length > 0 ? parts.join(' · ') : null,
  };
}

/** Append `detailText` to `baseMemo` without duplicating it when already present. */
export function appendMemoDetails(
  baseMemo: string | null,
  detailText: string | null
): string | null {
  if (!detailText) return baseMemo;
  const trimmed = baseMemo?.trim() ?? '';
  if (!trimmed) return detailText;
  if (trimmed.includes(detailText)) return baseMemo;
  return `${trimmed} · ${detailText}`;
}

/** A whole number searches the whole-unit part, and a sign restricts the direction. */
export function matchesAmount(milli: number, query: string): boolean {
  const amount = query.replace(/[₪,\s]/g, '').replace(MINUS_SIGN, '-');
  if (!/^[+-]?\d+(?:\.\d{0,2})?$/.test(amount)) return false;

  const shown = formatAmountForInput(milli);
  const signed = amount.startsWith('-') || amount.startsWith('+');
  const value = signed ? shown : shown.replace(/^-/, '');
  const digits = amount.replace(/^\+/, '');
  return digits.includes('.') ? value.startsWith(digits) : value.split('.')[0] === digits;
}
