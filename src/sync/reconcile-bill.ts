/**
 * Which of a card's bills a balance check compares, and which YNAB rows are "up to" that bill
 * (decision 0163). Pure: nothing here reads a file, a clock or YNAB.
 *
 * The candidates, newest first, are the upcoming bill (the smallest billing date after today)
 * and the last bill already charged (the largest on or before today). Each is compared with the
 * sum of YNAB's rows up to it, exactly, in milliunits; the first that matches is chosen, else the
 * newest one that could be compared. For a bill N with billing date D_N, a non-deleted YNAB row
 * that is `cleared` or `reconciled` (a split parent once, at its own amount) is up to N when it
 * is:
 *
 * 1. already `reconciled`, unless the strong tiers match it to a fetched row on a bill after N
 *    (or to a row on no bill yet); such a row is left out and listed in `laterBillReconciledIds`;
 * 2. `cleared` and matched by the strong tiers alone (`exactOnly`) to a fetched row whose
 *    `billingDate` is on or before D_N; a pending row has none, so it is never up to a bill;
 * 3. a `cleared` transfer (a row with a `transfer_account_id`) within `BILL_PAYMENT_DAYS` of a
 *    payment date before D_N: a bill's date or a fetched row's own `billingDate`, on the date
 *    alone; or an off-cycle debit's date, only when the transfer's amount is that debit's sum
 *    (an inflow to the card), so a bill's own payment a day or two after an off-cycle debit is
 *    never taken for it. One transfer counts once, however many such dates it is near; or
 * 4. `cleared` and dated before the fetch window; a row that is not a transfer also before every
 *    fetched row (the earlier of `windowStart` and the earliest fetched row's date), so older
 *    than any row the fetch can place. A transfer needs only the window: the fetch never places
 *    a card payment, and an earlier bill's payment can fall after the oldest fetched purchase.
 *
 * Any other row (an unmatched cleared row inside the window, a transfer near no payment date) is
 * not up to N and does not prevent a match: it stays cleared and is never reconciled.
 */
import { addDaysYmd } from './calendar.js';
import { matchTransactions } from './match-transactions.js';
import { toMilliunits } from './milliunits.js';
import type { ProviderBill, ProviderOffCycleDebit } from './provider-bills.js';
import type { DecisionLookup } from './sync-decisions.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';

/** How many days from a payment date (either side, inclusive) a transfer counts as its payment. */
export const BILL_PAYMENT_DAYS = 3;

export interface BillCandidate {
  billingDate: string;
  /** The bill as the card company shows it, milliunits (a charge is positive). */
  amountMilli: number;
  /** YNAB's rows up to this bill, milliunits; null when skipped. */
  upToMilli: number | null;
  /**
   * The sum of the `uncleared` payments (`paymentsToClear`) that would count for this bill if
   * they were `cleared`; 0 when none. A card payment is created from the bank account, so its
   * card side often stays `uncleared` until a person clears it. The candidate matches when
   * `upToMilli + pendingPaymentsMilli` equals the bill's negation.
   */
  pendingPaymentsMilli: number;
  skipped?: 'foreignCurrency';
}

/** An `uncleared` card payment a person clears so that the bill can match. */
export interface PaymentToClear {
  id: string;
  date: string;
  amountMilli: number;
  payee: string;
}

export interface BillEvaluation {
  /** Newest first: the upcoming bill, then the last charged one. */
  candidates: BillCandidate[];
  /** The first candidate that matches; else the newest one compared; null when none was. */
  chosen: BillCandidate | null;
  /** The `cleared` rows up to `chosen` (rules 2–4), in YNAB's order. */
  reconcileIds: { id: string; amountMilli: number }[];
  /** Reconciled rows the strong tiers place on a bill after `chosen` (rule 1's exception). */
  laterBillReconciledIds: string[];
  /** `cleared` rows matched to a fetched row on a bill after `chosen` ("stay cleared"). */
  laterBillCleared: number;
  /** Uncleared transfers that would be a payment (rule 3's dates and sums, any bill). */
  paymentsNotCleared: number;
  /** The uncleared payments `chosen` waits for, in YNAB's order; empty when none. */
  paymentsToClear: PaymentToClear[];
}

/** A YNAB row as read; one the caller has not filtered may still carry YNAB's `deleted`. */
type BillYnabRow = YnabTransaction & { deleted?: boolean };

/** Where the strong tiers put a YNAB row: the fetched row's bill, or null for no bill yet. */
type Placement = Map<string, string | null>;

interface UpTo {
  sumMilli: number;
  reconcileIds: { id: string; amountMilli: number }[];
  laterBillReconciledIds: string[];
  laterBillCleared: number;
  /** Rule 3's payments that are still `uncleared` (and so not in `sumMilli`). */
  pendingPayments: PaymentToClear[];
}

/**
 * The card's bill candidates and the rows up to the chosen one (the rules above). `providerRows`
 * must be this card's rows only: each row's `billingDate` becomes a payment date, so a row of
 * another card on the same login would let a transfer near that card's bill count here.
 */
export function evaluateBills(input: {
  provider: string;
  bills: readonly ProviderBill[];
  offCycleDebits: readonly ProviderOffCycleDebit[];
  /** Israel date (YYYY-MM-DD). */
  today: string;
  /** The first day the check fetched (YYYY-MM-DD). */
  windowStart: string;
  /**
   * This card's fetched rows, and only this card's: each row's `billingDate` is a payment date
   * for rule 3, so a row of another card would add that card's billing date.
   */
  providerRows: readonly ProviderTransaction[];
  /** The account's whole history (read with YNAB_FULL_HISTORY_SINCE). */
  ynabRows: readonly BillYnabRow[];
  decisions: DecisionLookup;
  directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
}): BillEvaluation {
  const ynabRows = input.ynabRows.filter((row) => row.deleted !== true);
  const placement = placeRows(input, ynabRows);
  const payments = collectPayments(input);
  const preWindow: PreWindow = {
    transfer: input.windowStart,
    other: preWindowCutoff(input.windowStart, input.providerRows),
  };

  const candidates: BillCandidate[] = [];
  const upToByDate = new Map<string, UpTo>();
  for (const bill of pickCandidateBills(input.bills, input.today)) {
    const amountMilli = toMilliunits(bill.shekel);
    if (bill.dollar !== 0 || bill.euro !== 0) {
      candidates.push({
        billingDate: bill.billingDate,
        amountMilli,
        upToMilli: null,
        pendingPaymentsMilli: 0,
        skipped: 'foreignCurrency',
      });
      continue;
    }
    const upTo = rowsUpTo(bill.billingDate, ynabRows, placement, payments, preWindow);
    upToByDate.set(bill.billingDate, upTo);
    candidates.push({
      billingDate: bill.billingDate,
      amountMilli,
      upToMilli: upTo.sumMilli,
      pendingPaymentsMilli: upTo.pendingPayments.reduce((sum, p) => sum + p.amountMilli, 0),
    });
  }

  const compared = candidates.filter((c) => c.upToMilli !== null);
  const chosen =
    compared.find((c) => (c.upToMilli ?? 0) + c.pendingPaymentsMilli === -c.amountMilli) ??
    compared[0] ??
    null;
  const upTo = chosen === null ? undefined : upToByDate.get(chosen.billingDate);

  return {
    candidates,
    chosen,
    reconcileIds: upTo?.reconcileIds ?? [],
    laterBillReconciledIds: upTo?.laterBillReconciledIds ?? [],
    laterBillCleared: upTo?.laterBillCleared ?? 0,
    paymentsNotCleared: countPaymentsNotCleared(ynabRows, placement, payments),
    paymentsToClear: upTo?.pendingPayments ?? [],
  };
}

/** Rule 4's cutoffs: a transfer is pre-window before `transfer`, any other row before `other`. */
interface PreWindow {
  transfer: string;
  other: string;
}

/**
 * Rule 4's cutoff for a row that is not a transfer: the earlier of `windowStart` and the earliest
 * fetched row's date. A check that keeps every row can hold rows from before its window, and a
 * cleared row the fetch could have placed is never taken as pre-window.
 */
function preWindowCutoff(
  windowStart: string,
  providerRows: readonly ProviderTransaction[]
): string {
  let cutoff = windowStart;
  for (const row of providerRows) if (row.date < cutoff) cutoff = row.date;
  return cutoff;
}

/** The upcoming bill and the last charged one, newest first; either may be missing. */
function pickCandidateBills(bills: readonly ProviderBill[], today: string): ProviderBill[] {
  let upcoming: ProviderBill | undefined;
  let lastCharged: ProviderBill | undefined;
  for (const bill of bills) {
    if (bill.billingDate > today) {
      if (upcoming === undefined || bill.billingDate < upcoming.billingDate) upcoming = bill;
    } else if (lastCharged === undefined || bill.billingDate > lastCharged.billingDate) {
      lastCharged = bill;
    }
  }
  return [upcoming, lastCharged].filter((bill): bill is ProviderBill => bill !== undefined);
}

/** Each YNAB row the strong tiers claim, with its fetched row's bill (null: no bill yet). */
function placeRows(
  input: {
    provider: string;
    providerRows: readonly ProviderTransaction[];
    decisions: DecisionLookup;
    directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  },
  ynabRows: YnabTransaction[]
): Placement {
  const result = matchTransactions([...input.providerRows], ynabRows, {
    provider: input.provider,
    decisions: input.decisions,
    directives: input.directives,
    exactOnly: true,
  });
  const placement: Placement = new Map();
  for (const pair of [...result.matchedTransactions, ...result.pendingMatches]) {
    const bill = pair.provider.pending === true ? undefined : pair.provider.billingDate;
    placement.set(pair.ynab.id, bill ?? null);
  }
  return placement;
}

/**
 * Where a card payment may land: the billing dates (the bills' and the fetched rows' own), which
 * a transfer pairs with on the date alone, and the off-cycle debits, which a transfer pairs with
 * only at the debit's own sum, as an inflow to the card.
 */
interface Payments {
  billingDates: string[];
  offCycle: { date: string; amountMilli: number }[];
}

function collectPayments(input: {
  bills: readonly ProviderBill[];
  offCycleDebits: readonly ProviderOffCycleDebit[];
  providerRows: readonly ProviderTransaction[];
}): Payments {
  const dates = new Set<string>();
  for (const bill of input.bills) dates.add(bill.billingDate);
  for (const row of input.providerRows) {
    if (row.pending !== true && row.billingDate !== undefined) dates.add(row.billingDate);
  }
  return {
    billingDates: [...dates].sort(),
    offCycle: input.offCycleDebits.map((debit) => ({
      date: debit.date,
      amountMilli: toMilliunits(debit.shekel),
    })),
  };
}

/**
 * Whether a transfer is a card payment dated before `before` (any date when null): within
 * `BILL_PAYMENT_DAYS` of a billing date, or of an off-cycle debit whose sum it equals.
 */
function isPaymentBefore(row: YnabTransaction, payments: Payments, before: string | null): boolean {
  const inTime = (paid: string): boolean =>
    (before === null || paid < before) && isNear(row.date, paid);
  return (
    payments.billingDates.some(inTime) ||
    payments.offCycle.some((debit) => row.amount === debit.amountMilli && inTime(debit.date))
  );
}

/** Whether `date` is within `BILL_PAYMENT_DAYS` of `paymentDate`, both ends included. */
function isNear(date: string, paymentDate: string): boolean {
  return (
    date >= addDaysYmd(paymentDate, -BILL_PAYMENT_DAYS) &&
    date <= addDaysYmd(paymentDate, BILL_PAYMENT_DAYS)
  );
}

const isTransfer = (row: YnabTransaction): boolean =>
  row.transfer_account_id !== undefined && row.transfer_account_id !== null;

/** The rows up to the bill charged on `billingDate` (rules 1–4) and what they leave out. */
function rowsUpTo(
  billingDate: string,
  ynabRows: readonly YnabTransaction[],
  placement: Placement,
  payments: Payments,
  preWindow: PreWindow
): UpTo {
  const upTo: UpTo = {
    sumMilli: 0,
    reconcileIds: [],
    laterBillReconciledIds: [],
    laterBillCleared: 0,
    pendingPayments: [],
  };
  const lock = (row: YnabTransaction): void => {
    upTo.sumMilli += row.amount;
    upTo.reconcileIds.push({ id: row.id, amountMilli: row.amount });
  };

  for (const row of ynabRows) {
    if (
      row.cleared === 'uncleared' &&
      !placement.has(row.id) &&
      isTransfer(row) &&
      isPaymentBefore(row, payments, billingDate)
    ) {
      // Rule 3's payment, not yet cleared: the bill may match once a person clears it.
      upTo.pendingPayments.push({
        id: row.id,
        date: row.date,
        amountMilli: row.amount,
        payee: row.payee_name ?? '',
      });
      continue;
    }
    if (row.cleared !== 'cleared' && row.cleared !== 'reconciled') continue;
    if (placement.has(row.id)) {
      const bill = placement.get(row.id) ?? null;
      const onOrBefore = bill !== null && bill <= billingDate;
      if (row.cleared === 'reconciled') {
        // Rule 1, and its exception: a row on a later bill (or on none yet) waits for its own.
        if (onOrBefore) upTo.sumMilli += row.amount;
        else upTo.laterBillReconciledIds.push(row.id);
      } else if (onOrBefore) {
        lock(row); // Rule 2.
      } else if (bill !== null) {
        upTo.laterBillCleared += 1;
      }
      continue;
    }
    if (row.cleared === 'reconciled') {
      upTo.sumMilli += row.amount; // Rule 1.
    } else if (row.date < (isTransfer(row) ? preWindow.transfer : preWindow.other)) {
      lock(row); // Rule 4.
    } else if (isTransfer(row) && isPaymentBefore(row, payments, billingDate)) {
      lock(row); // Rule 3.
    }
  }
  return upTo;
}

/** Unclaimed transfers still `uncleared` in YNAB that sit near a payment date. */
function countPaymentsNotCleared(
  ynabRows: readonly YnabTransaction[],
  placement: Placement,
  payments: Payments
): number {
  return ynabRows.filter(
    (row) =>
      row.cleared === 'uncleared' &&
      !placement.has(row.id) &&
      isTransfer(row) &&
      isPaymentBefore(row, payments, null)
  ).length;
}
