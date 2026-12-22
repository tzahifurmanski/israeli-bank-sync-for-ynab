import { describe, it, expect } from '@jest/globals';
import { BILL_PAYMENT_DAYS, evaluateBills, type BillEvaluation } from './reconcile-bill.js';
import { generateImportId } from './import-id.js';
import { EMPTY_DECISION_LOOKUP } from './sync-decisions.js';
import {
  itemAt,
  offCycleDebit,
  providerBill,
  providerTx,
  subTx,
  ynabTx,
} from './test-support/index.js';
import type { ProviderBill, ProviderOffCycleDebit } from './provider-bills.js';
import type { ProviderTransaction, YnabTransaction } from './types.js';

// Card 7103, invented sums. Today is 21 December 2026: its last charged bill is 10 December, its
// upcoming bill 10 January.
const TODAY = '2026-12-21';
const WINDOW_START = '2026-10-01';
const LAST = '2026-12-10';
const UP = '2027-01-10';
const LATER = '2027-02-10';

/** A purchase on the 10 December bill, at the card company and in YNAB. */
const A_TX = providerTx({
  identifier: 'a-7103',
  date: '2026-11-20',
  amount: -100,
  description: 'Card 7103 shop A',
  billingDate: LAST,
});
const A_YNAB = ynabTx({ id: 'y-a', date: '2026-11-20', amount: -100_000, cleared: 'cleared' });

/** A purchase on the 10 January bill. */
const C_TX = providerTx({
  identifier: 'c-7103',
  date: '2026-12-10',
  amount: -40,
  description: 'Card 7103 shop C',
  billingDate: UP,
});
const C_YNAB = ynabTx({ id: 'y-c', date: '2026-12-10', amount: -40_000, cleared: 'cleared' });

/** The bank's payment of the 10 December bill, on its billing date. */
const PAY_LAST = ynabTx({
  id: 'y-pay',
  date: LAST,
  amount: 100_000,
  payee_name: 'Transfer : Bank',
  cleared: 'cleared',
  transfer_account_id: 'acct-bank',
});

function run(input: {
  provider?: string;
  bills: ProviderBill[];
  offCycleDebits?: ProviderOffCycleDebit[];
  today?: string;
  windowStart?: string;
  providerRows: ProviderTransaction[];
  ynabRows: Array<YnabTransaction & { deleted?: boolean }>;
}): BillEvaluation {
  return evaluateBills({
    provider: input.provider ?? 'isracard',
    bills: input.bills,
    offCycleDebits: input.offCycleDebits ?? [],
    today: input.today ?? TODAY,
    windowStart: input.windowStart ?? WINDOW_START,
    providerRows: input.providerRows,
    ynabRows: input.ynabRows,
    decisions: EMPTY_DECISION_LOOKUP,
    directives: new Map(),
  });
}

const ids = (evaluation: BillEvaluation): string[] => evaluation.reconcileIds.map((r) => r.id);

describe('evaluateBills (card 7103)', () => {
  it('a later-bill row is never in reconcileIds', () => {
    // The upcoming bill is off (its rows sum to −140 against a ₪40 bill); the last charged
    // bill holds A alone and matches. C is on the later bill and must stay out.
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB],
    });

    expect(result.chosen?.billingDate).toBe(LAST);
    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a']);
    expect(result.laterBillCleared).toBe(1);
  });

  it('a payment of bill N itself is not counted for N (only for later bills)', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...PAY_LAST, date: '2026-12-11' })],
    });

    const [upcoming, last] = [itemAt(result.candidates, 0), itemAt(result.candidates, 1)];
    expect(last.billingDate).toBe(LAST);
    expect(last.upToMilli).toBe(-100_000);
    expect(upcoming.billingDate).toBe(UP);
    expect(upcoming.upToMilli).toBe(-40_000);
  });

  it.each([
    ['3 days after', '2026-12-13', -40_000],
    ['3 days before', '2026-12-07', -40_000],
    ['4 days after', '2026-12-14', -140_000],
    ['4 days before', '2026-12-06', -140_000],
  ])(
    'a payment of an earlier bill counts only within ±3 days of D_M: %s (%s)',
    (_label, payDate, upcomingUpTo) => {
      const result = run({
        bills: [
          providerBill({ billingDate: LAST, shekel: 90 }),
          providerBill({ billingDate: UP, shekel: 40 }),
        ],
        providerRows: [A_TX, C_TX],
        ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...PAY_LAST, date: payDate })],
      });

      expect(BILL_PAYMENT_DAYS).toBe(3);
      expect(itemAt(result.candidates, 0).upToMilli).toBe(upcomingUpTo);
      const counted = upcomingUpTo === -40_000;
      expect(ids(result).includes('y-pay')).toBe(counted);
    }
  );

  it("Cal's upcoming bill counts last month's payment through the rows' billing dates", () => {
    const result = run({
      provider: 'visaCal',
      bills: [providerBill({ billingDate: UP, shekel: 40 })],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.chosen).toEqual({
      billingDate: UP,
      amountMilli: 40_000,
      upToMilli: -40_000,
      pendingPaymentsMilli: 0,
    });
    expect(result.paymentsToClear).toEqual([]);
    expect(ids(result)).toEqual(['y-a', 'y-c', 'y-pay']);
  });

  it('an off-cycle charge and its bank payment cancel for the bill they belong to', () => {
    // X is charged straight to the bank on 15 December, outside the 10 January bill it is
    // listed under; the bank pays it into the card account on 16 December.
    const xTx = providerTx({
      identifier: 'x-7103',
      date: '2026-12-12',
      amount: -500,
      description: 'Card 7103 shop X',
      billingDate: UP,
    });
    const xYnab = ynabTx({ id: 'y-x', date: '2026-12-12', amount: -500_000, cleared: 'cleared' });
    const xPay = ynabTx({
      id: 'y-x-pay',
      date: '2026-12-16',
      amount: 500_000,
      payee_name: 'Transfer : Bank',
      cleared: 'cleared',
      transfer_account_id: 'acct-bank',
    });

    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      offCycleDebits: [offCycleDebit({ date: '2026-12-15', shekel: 500 })],
      providerRows: [A_TX, C_TX, xTx],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST, xYnab, xPay],
    });

    expect(result.chosen?.billingDate).toBe(UP);
    expect(result.chosen?.upToMilli).toBe(-40_000);
    expect(ids(result)).toEqual(['y-a', 'y-c', 'y-pay', 'y-x', 'y-x-pay']);
  });

  it("an off-cycle debit just before D_N does not pull bill N's own payment into N", () => {
    // X is debited off-cycle on 8 December (D_N − 2) and paid on that day; bill N's own
    // payment lands on D_N, two days from the off-cycle date but of another amount.
    const xTx = providerTx({
      identifier: 'x-7103',
      date: '2026-11-25',
      amount: -500,
      description: 'Card 7103 shop X',
      billingDate: LAST,
    });
    const xYnab = ynabTx({ id: 'y-x', date: '2026-11-25', amount: -500_000, cleared: 'cleared' });
    const xPay = ynabTx({ ...PAY_LAST, id: 'y-x-pay', date: '2026-12-08', amount: 500_000 });

    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      offCycleDebits: [offCycleDebit({ date: '2026-12-08', shekel: 500 })],
      providerRows: [A_TX, xTx],
      ynabRows: [A_YNAB, xYnab, xPay, PAY_LAST],
    });

    expect(result.chosen?.billingDate).toBe(LAST);
    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a', 'y-x', 'y-x-pay']);
  });

  it("a transfer near an off-cycle date at another amount is not that debit's payment", () => {
    const xTx = providerTx({
      identifier: 'x-7103',
      date: '2026-12-12',
      amount: -500,
      description: 'Card 7103 shop X',
      billingDate: UP,
    });
    const xYnab = ynabTx({ id: 'y-x', date: '2026-12-12', amount: -500_000, cleared: 'cleared' });
    const other = ynabTx({ ...PAY_LAST, id: 'y-other', date: '2026-12-16', amount: 450_000 });

    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      offCycleDebits: [offCycleDebit({ date: '2026-12-15', shekel: 500 })],
      providerRows: [A_TX, C_TX, xTx],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST, xYnab, other],
    });

    expect(itemAt(result.candidates, 0).upToMilli).toBe(-540_000);
    expect(ids(result).includes('y-other')).toBe(false);
  });

  it('a transfer near several payment dates counts once', () => {
    const result = run({
      bills: [providerBill({ billingDate: UP, shekel: 40 })],
      offCycleDebits: [offCycleDebit({ date: '2026-12-12', shekel: 100 })],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...PAY_LAST, date: '2026-12-11' })],
    });

    expect(itemAt(result.candidates, 0).upToMilli).toBe(-40_000);
  });

  it('a foreign-currency bill is skipped', () => {
    // The upcoming bill would match on its shekel part, but it has a dollar part too.
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40, dollar: 12 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(itemAt(result.candidates, 0)).toEqual({
      billingDate: UP,
      amountMilli: 40_000,
      upToMilli: null,
      pendingPaymentsMilli: 0,
      skipped: 'foreignCurrency',
    });
    expect(result.chosen?.billingDate).toBe(LAST);
  });

  it('all candidates skipped gives chosen null', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100, euro: 5 }),
        providerBill({ billingDate: UP, shekel: 40, dollar: 12 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.candidates.map((c) => c.skipped)).toEqual(['foreignCurrency', 'foreignCurrency']);
    expect(result.chosen).toBeNull();
    expect(result.reconcileIds).toEqual([]);
    expect(result.laterBillReconciledIds).toEqual([]);
    expect(result.laterBillCleared).toBe(0);
  });

  it('the newest matching candidate wins', () => {
    // Both bills match: the upcoming one is the point.
    const both = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });
    expect(both.candidates.map((c) => c.billingDate)).toEqual([UP, LAST]);
    expect(both.chosen?.billingDate).toBe(UP);

    // The upcoming bill is off; the last charged one matches and is chosen.
    const lastOnly = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 41 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });
    expect(lastOnly.chosen?.billingDate).toBe(LAST);
    expect(ids(lastOnly)).toEqual(['y-a']);
  });

  it('no match chooses the upcoming bill', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 99 }),
        providerBill({ billingDate: UP, shekel: 41 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.chosen).toEqual({
      billingDate: UP,
      amountMilli: 41_000,
      upToMilli: -40_000,
      pendingPaymentsMilli: 0,
    });
    expect(ids(result)).toEqual(['y-a', 'y-c', 'y-pay']);
  });

  it('only the upcoming and the last charged bills are candidates, newest first', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LATER, shekel: 7 }),
        providerBill({ billingDate: '2026-11-10', shekel: 3 }),
        providerBill({ billingDate: UP, shekel: 40 }),
        providerBill({ billingDate: LAST, shekel: 100 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.candidates.map((c) => c.billingDate)).toEqual([UP, LAST]);
  });

  it('a pre-window cleared row counts', () => {
    const old = ynabTx({ id: 'y-old', date: '2026-09-15', amount: -30_000, cleared: 'cleared' });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 130 })],
      providerRows: [A_TX],
      ynabRows: [old, A_YNAB],
    });

    expect(result.chosen?.upToMilli).toBe(-130_000);
    expect(ids(result)).toEqual(['y-old', 'y-a']);
  });

  it('a cleared row is pre-window only before the earliest fetched row, too', () => {
    // The fetch kept a row from before the window (E, on an earlier bill), so the fetch could
    // classify any row from E's date on: an unmatched cleared row after E is not pre-window.
    const eTx = providerTx({
      identifier: 'e-7103',
      date: '2026-09-10',
      amount: -20,
      description: 'Card 7103 shop E',
      billingDate: '2026-10-10',
    });
    const eYnab = ynabTx({ id: 'y-e', date: '2026-09-10', amount: -20_000, cleared: 'cleared' });
    const older = ynabTx({ id: 'y-older', date: '2026-09-01', amount: -5_000, cleared: 'cleared' });
    const stray = ynabTx({
      id: 'y-stray',
      date: '2026-09-20',
      amount: -30_000,
      cleared: 'cleared',
    });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 125 })],
      providerRows: [eTx, A_TX],
      ynabRows: [older, eYnab, stray, A_YNAB],
    });

    expect(result.chosen?.upToMilli).toBe(-125_000);
    expect(ids(result)).toEqual(['y-older', 'y-e', 'y-a']);
  });

  it("an earlier bill's payment before the window counts, though a fetched row is older", () => {
    // The check fetches from 1 November; the 10 December bill holds O, bought 5 October, so the
    // fetch reaches back before the October bill's payment (10 October, +30, which paid Q). That
    // payment is a transfer the fetch never places: it counts as pre-window by the window alone.
    const oTx = providerTx({
      identifier: 'o-7103',
      date: '2026-10-05',
      amount: -100,
      description: 'Card 7103 shop O',
      billingDate: LAST,
    });
    const oYnab = ynabTx({ id: 'y-o', date: '2026-10-05', amount: -100_000, cleared: 'cleared' });
    const q = ynabTx({ id: 'y-q', date: '2026-09-20', amount: -30_000, cleared: 'cleared' });
    const payOctober = ynabTx({ ...PAY_LAST, id: 'y-pay-oct', date: '2026-10-10', amount: 30_000 });
    const result = run({
      windowStart: '2026-11-01',
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [oTx, C_TX],
      ynabRows: [q, payOctober, oYnab, C_YNAB, PAY_LAST],
    });

    expect(result.candidates.map((c) => c.upToMilli)).toEqual([-40_000, -100_000]);
    expect(result.chosen?.billingDate).toBe(UP);
    expect(ids(result)).toEqual(['y-q', 'y-pay-oct', 'y-o', 'y-c', 'y-pay']);
  });

  it('an in-window unmatched cleared row is never locked and does not prevent a match', () => {
    const stray = ynabTx({
      id: 'y-stray',
      date: '2026-11-15',
      amount: -55_000,
      cleared: 'cleared',
    });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX],
      ynabRows: [A_YNAB, stray],
    });

    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a']);
  });

  it('an in-window transfer near no billing date is not counted', () => {
    const early = ynabTx({ ...PAY_LAST, id: 'y-early', date: '2026-11-10', amount: 20_000 });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX],
      ynabRows: [A_YNAB, early],
    });

    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a']);
  });

  it('an already reconciled row counts toward the bill', () => {
    const old = ynabTx({ id: 'y-rec', date: '2026-08-01', amount: -20_000, cleared: 'reconciled' });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 120 })],
      providerRows: [A_TX],
      ynabRows: [old, A_YNAB],
    });

    expect(result.chosen?.upToMilli).toBe(-120_000);
    // A reconciled row is never sent again.
    expect(ids(result)).toEqual(['y-a']);
  });

  it('a row reconciled on a later bill is left out of the sum and listed', () => {
    const cReconciled = ynabTx({ ...C_YNAB, cleared: 'reconciled' });
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 41 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, cReconciled],
    });

    expect(result.chosen?.billingDate).toBe(LAST);
    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(result.laterBillReconciledIds).toEqual(['y-c']);
    expect(ids(result)).toEqual(['y-a']);
  });

  it('a payment whose card side is uncleared is not counted', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 90 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...PAY_LAST, cleared: 'uncleared' })],
    });

    expect(itemAt(result.candidates, 0).upToMilli).toBe(-140_000);
    expect(ids(result).includes('y-pay')).toBe(false);
    expect(result.paymentsNotCleared).toBe(1);
  });

  it('counts no uncleared payment when every payment is cleared', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [
        A_YNAB,
        C_YNAB,
        PAY_LAST,
        ynabTx({ ...PAY_LAST, id: 'y-far', date: '2026-11-10', cleared: 'uncleared' }),
      ],
    });

    expect(result.paymentsNotCleared).toBe(0);
  });

  it('a zero bill matches only rows summing to 0', () => {
    // The upcoming bill is ₪0 (no charges): A and its payment cancel; D is on a later bill.
    const dTx = providerTx({
      identifier: 'd-7103',
      date: '2026-12-15',
      amount: -60,
      description: 'Card 7103 shop D',
      billingDate: LATER,
    });
    const dYnab = ynabTx({ id: 'y-d', date: '2026-12-15', amount: -60_000, cleared: 'cleared' });
    const bills = [
      providerBill({ billingDate: LAST, shekel: 100 }),
      providerBill({ billingDate: UP, shekel: 0 }),
      providerBill({ billingDate: LATER, shekel: 60 }),
    ];

    const zero = run({
      bills,
      providerRows: [A_TX, dTx],
      ynabRows: [A_YNAB, PAY_LAST, dYnab],
    });
    expect(zero.chosen).toEqual({
      billingDate: UP,
      amountMilli: 0,
      upToMilli: 0,
      pendingPaymentsMilli: 0,
    });
    expect(ids(zero)).toEqual(['y-a', 'y-pay']);
    expect(zero.laterBillCleared).toBe(1);

    // A row on the zero bill itself: it no longer sums to 0, so it does not match.
    const notZero = run({
      bills,
      providerRows: [A_TX, C_TX, dTx],
      ynabRows: [A_YNAB, PAY_LAST, C_YNAB, dYnab],
    });
    expect(itemAt(notZero.candidates, 0).upToMilli).toBe(-40_000);
    expect(notZero.chosen?.billingDate).toBe(LAST);
  });

  it('today equal to a billing date makes it the last charged', () => {
    const result = run({
      today: LAST,
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.candidates.map((c) => c.billingDate)).toEqual([UP, LAST]);
  });

  it('a pending provider row is never up to a bill', () => {
    const pendingTx = providerTx({
      identifier: 'p-7103',
      date: '2026-11-25',
      amount: -70,
      description: 'Card 7103 shop P',
      pending: true,
    });
    const pendingYnab = ynabTx({
      id: 'y-p',
      date: '2026-11-25',
      amount: -70_000,
      cleared: 'cleared',
    });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX, pendingTx],
      ynabRows: [A_YNAB, pendingYnab],
    });

    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a']);
  });

  it('a split parent counts once, at its own amount', () => {
    const split = ynabTx({
      ...A_YNAB,
      subtransactions: [
        subTx({ id: 'sub-1', amount: -60_000 }),
        subTx({ id: 'sub-2', amount: -40_000 }),
      ],
    });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX],
      ynabRows: [split],
    });

    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(result.reconcileIds).toEqual([{ id: 'y-a', amountMilli: -100_000 }]);
  });

  it('a deleted row is ignored', () => {
    const deleted = {
      ...ynabTx({ id: 'y-del', date: '2026-09-15', amount: -30_000, cleared: 'cleared' }),
      deleted: true,
    };
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX],
      ynabRows: [deleted, A_YNAB],
    });

    expect(result.chosen?.upToMilli).toBe(-100_000);
    expect(ids(result)).toEqual(['y-a']);
  });

  it('matches only through the strong tiers, never a weak one', () => {
    // A schedule-merged row six days from A at A's amount: pass 2 (tier 5.5) would claim it.
    const weak = ynabTx({
      id: 'y-weak',
      date: '2026-11-26',
      amount: -100_000,
      cleared: 'cleared',
      matched_transaction_id: 'y-hidden',
    });
    const result = run({
      bills: [providerBill({ billingDate: LAST, shekel: 100 })],
      providerRows: [A_TX],
      ynabRows: [weak],
    });

    expect(result.chosen?.upToMilli).toBe(0);
    expect(result.reconcileIds).toEqual([]);
  });

  it('gives no candidate and no choice without bills', () => {
    const result = run({ bills: [], providerRows: [A_TX], ynabRows: [A_YNAB] });

    expect(result).toEqual({
      candidates: [],
      chosen: null,
      reconcileIds: [],
      laterBillReconciledIds: [],
      laterBillCleared: 0,
      paymentsNotCleared: 0,
      paymentsToClear: [],
    });
  });
});

describe('evaluateBills: a payment still uncleared on the card (card 7103)', () => {
  const BILLS = [
    providerBill({ billingDate: LAST, shekel: 100 }),
    providerBill({ billingDate: UP, shekel: 40 }),
  ];
  const UNCLEARED_PAY = ynabTx({ ...PAY_LAST, cleared: 'uncleared' });

  it('matches a bill that is off by exactly its uncleared payment, and lists the payment', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, UNCLEARED_PAY],
    });

    expect(result.chosen).toEqual({
      billingDate: UP,
      amountMilli: 40_000,
      upToMilli: -140_000,
      pendingPaymentsMilli: 100_000,
    });
    expect(result.paymentsToClear).toEqual([
      { id: 'y-pay', date: LAST, amountMilli: 100_000, payee: 'Transfer : Bank' },
    ]);
    // The payment is not a row a reconcile would lock: it is cleared first.
    expect(ids(result)).toEqual(['y-a', 'y-c']);
  });

  it('does not match when the payment is the wrong amount', () => {
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 999 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...UNCLEARED_PAY, amount: 90_000 })],
    });

    expect(result.chosen?.billingDate).toBe(UP);
    expect(result.chosen?.upToMilli).toBe(-140_000);
    expect(result.chosen?.pendingPaymentsMilli).toBe(90_000);
    // Off by 10, not matched; the payment is still listed as the one to clear.
    expect(result.paymentsToClear.map((p) => p.id)).toEqual(['y-pay']);
  });

  it('an uncleared transfer far from every payment date is not a payment to clear', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...UNCLEARED_PAY, date: '2026-11-10' })],
    });

    expect(result.chosen?.pendingPaymentsMilli).toBe(0);
    expect(result.paymentsToClear).toEqual([]);
  });

  it('an uncleared row that is not a transfer is not a payment to clear', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [
        A_YNAB,
        C_YNAB,
        ynabTx({ id: 'y-plain', date: LAST, amount: 100_000, cleared: 'uncleared' }),
      ],
    });

    expect(result.chosen?.pendingPaymentsMilli).toBe(0);
    expect(result.paymentsToClear).toEqual([]);
  });

  it('a deleted uncleared transfer is not a payment to clear', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, { ...UNCLEARED_PAY, deleted: true }],
    });

    expect(result.paymentsToClear).toEqual([]);
  });

  it('a cleared payment is not listed, as before', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST],
    });

    expect(result.chosen?.pendingPaymentsMilli).toBe(0);
    expect(result.paymentsToClear).toEqual([]);
  });

  it('a payment of bill N itself is not pending for N, only for a later bill', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, ynabTx({ ...UNCLEARED_PAY, date: '2026-12-11' })],
    });

    const last = itemAt(result.candidates, 1);
    expect(last.billingDate).toBe(LAST);
    expect(last.pendingPaymentsMilli).toBe(0);
    expect(itemAt(result.candidates, 0).pendingPaymentsMilli).toBe(100_000);
  });

  it('a payment a strong tier placed is not pending', () => {
    // The bank row's import id names the transfer: the strong tiers claim it, so it is no payment.
    const bankRow = providerTx({
      identifier: 'pay-7103',
      date: LAST,
      amount: 100,
      description: 'Card 7103 payment',
      billingDate: LAST,
    });
    const importId = generateImportId(bankRow, 'isracard');
    const claimed = ynabTx({ ...UNCLEARED_PAY, id: 'y-claimed', import_id: importId ?? null });
    expect(importId).toBeDefined();
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX, bankRow],
      ynabRows: [A_YNAB, C_YNAB, claimed],
    });

    expect(result.paymentsToClear).toEqual([]);
    expect(itemAt(result.candidates, 0).pendingPaymentsMilli).toBe(0);
  });

  it('pairs an off-cycle debit with an uncleared payment by its amount alone', () => {
    const xTx = providerTx({
      identifier: 'x-7103',
      date: '2026-12-12',
      amount: -500,
      description: 'Card 7103 shop X',
      billingDate: UP,
    });
    const xYnab = ynabTx({ id: 'y-x', date: '2026-12-12', amount: -500_000, cleared: 'cleared' });
    const xPay = ynabTx({
      id: 'y-x-pay',
      date: '2026-12-16',
      amount: 500_000,
      payee_name: 'Transfer : Bank',
      cleared: 'uncleared',
      transfer_account_id: 'acct-bank',
    });
    const result = run({
      bills: BILLS,
      offCycleDebits: [offCycleDebit({ date: '2026-12-15', shekel: 500 })],
      providerRows: [A_TX, C_TX, xTx],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST, xYnab, xPay],
    });

    expect(result.chosen?.billingDate).toBe(UP);
    expect(result.chosen?.upToMilli).toBe(-540_000);
    expect(result.chosen?.pendingPaymentsMilli).toBe(500_000);
    expect(result.paymentsToClear.map((p) => p.id)).toEqual(['y-x-pay']);

    // At another amount the same transfer is no payment.
    const other = run({
      bills: BILLS,
      offCycleDebits: [offCycleDebit({ date: '2026-12-15', shekel: 500 })],
      providerRows: [A_TX, C_TX, xTx],
      ynabRows: [A_YNAB, C_YNAB, PAY_LAST, xYnab, { ...xPay, amount: 450_000 }],
    });
    expect(other.paymentsToClear).toEqual([]);
  });

  it('lists the payments of the chosen bill only, in YNAB order', () => {
    // Bill LAST is chosen (it matches); the payment of LAST is on its own date and not before it.
    const result = run({
      bills: [
        providerBill({ billingDate: LAST, shekel: 100 }),
        providerBill({ billingDate: UP, shekel: 999 }),
      ],
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, UNCLEARED_PAY],
    });

    expect(result.chosen?.billingDate).toBe(LAST);
    expect(result.paymentsToClear).toEqual([]);
  });

  it('keeps paymentsNotCleared as the broad count', () => {
    const result = run({
      bills: BILLS,
      providerRows: [A_TX, C_TX],
      ynabRows: [A_YNAB, C_YNAB, UNCLEARED_PAY],
    });

    expect(result.paymentsNotCleared).toBe(1);
  });
});
