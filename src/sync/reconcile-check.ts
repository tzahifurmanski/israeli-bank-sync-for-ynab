/**
 * The reconciliation check, pure: the row diff between a provider's fetched window and the same
 * account in YNAB, and the account's state from one stored check. Nothing here reads a file, a
 * clock or YNAB; the worker builds the check and the app reads it back. Reaches client bundles.
 */
import { addDaysYmd, israelYmd } from './calendar.js';
import { toMilliunits } from './milliunits.js';
import { isIgnoredBankRow, HISTORY_LOOKBACK_DAYS } from './match-criteria.js';
import { matchTransactions } from './match-transactions.js';
import type { DecisionLookup } from './sync-decisions.js';
import { BALANCE_BASIS, type BalanceBasis, type ProviderBalance } from './provider-balance.js';
import { evaluateBills, type BillCandidate, type PaymentToClear } from './reconcile-bill.js';
import type { ProviderBill, ProviderOffCycleDebit } from './provider-bills.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';

export const RECONCILE_CHECK_SCHEMA_VERSION = 2;
/** How long a stored check stays current: a day, so a person can come back to it (decision 0168). */
export const CHECK_FRESH_MS = 24 * 60 * 60_000;
/** YNAB rows this close to the window start are not judged: the provider may not show them. */
export const RECONCILE_EDGE_MARGIN_DAYS = 3;

export interface CheckRow {
  ynabId?: string;
  date: string;
  amountMilli: number;
  payee: string;
  label?: 'ignored' | 'skippedByRule';
}

/** The bill a bill-basis check compared (decision 0163); milliunits, a charge is positive. */
export interface CheckedBill {
  /** The Israel date the bill is charged (YYYY-MM-DD). */
  billingDate: string;
  /** The bill as the card company shows it. */
  amountMilli: number;
  /** YNAB's rows up to this bill, signed as YNAB signs a card (a charge is negative). */
  upToMilli: number;
}

export interface ReconcileCheck {
  schemaVersion: 2;
  ynabAccountId: string;
  provider: string;
  /** ISO instant. */
  checkedAt: string;
  window: { start: string; end: string };
  basis: BalanceBasis;
  /**
   * What YNAB's rows must sum to: the provider's balance, or for a `bill` check `-bill.amountMilli`
   * (null when there is no bill).
   */
  providerBalanceMilli: number | null;
  balanceDate: string | null;
  /** The bill a `bill` check compared; null for another basis, or when the card gave no bill. */
  bill: CheckedBill | null;
  /** Every bill the check could compare, newest first; empty for another basis. */
  billCandidates: BillCandidate[];
  /**
   * The `cleared` rows up to `bill`, which a reconcile would lock; empty for another basis. Never
   * sent to a page.
   */
  reconcileIds: { id: string; amountMilli: number }[];
  /** Reconciled rows the strong tiers place on a bill after `bill`. Never sent to a page. */
  laterBillReconciledIds: string[];
  /** `cleared` rows on a bill after `bill`; they stay cleared. */
  laterBillCleared: number;
  /** Uncleared transfers that would be a payment of a bill. */
  paymentsNotCleared: number;
  /**
   * The `uncleared` card payments `bill` waits for: it matches once a person clears them. Sent to
   * the page (its Mark cleared button needs the ids). A file written before it was kept has none.
   */
  paymentsToClear: PaymentToClear[];
  /** The account's cleared_balance, read in the same job. */
  ynabClearedAtCheck: number;
  atSourceNotInYnab: CheckRow[];
  clearedInYnabNotAtSource: CheckRow[];
  pendingAtSource: CheckRow[];
  completedAtSourceUnclearedInYnab: CheckRow[];
  transfersNotChecked: number;
  /**
   * What the check compared from the provider's side, so it can be compared again with YNAB as
   * it is now (`rematchCheck`): the rows, each with its rule directive, and for a `bill` check
   * the card's bills and off-cycle debits. Absent in a check stored before it was kept. Never
   * sent to a page.
   */
  source?: CheckSource;
  /**
   * Set when a sync saved the bank's half (`syncedCheck`): the lists and the bill fields are empty
   * until `rematchCheck` compares it with YNAB. A check job's own check has none.
   */
  savedBy?: 'sync';
  /**
   * With `savedBy`: the id of the review session that sync wrote, which tells a later sync that
   * saved no check of its own. Never sent to a page.
   */
  sessionId?: string;
}

export interface CheckSource {
  /** The provider rows the check compared. */
  rows: ProviderTransaction[];
  /** The rule directive each row was matched under, index-aligned with `rows`. */
  directives: ResolvedRowDirective[];
  /** A `bill` check only: the card's bills. A file stored before they were kept has none. */
  bills?: ProviderBill[];
  /** A `bill` check only, with `bills`: the card's off-cycle debits. */
  offCycleDebits?: ProviderOffCycleDebit[];
}

/** The four row lists and the transfer count: what matching the bank's rows with YNAB's gives. */
type CheckLists = Pick<
  ReconcileCheck,
  | 'atSourceNotInYnab'
  | 'clearedInYnabNotAtSource'
  | 'pendingAtSource'
  | 'completedAtSourceUnclearedInYnab'
  | 'transfersNotChecked'
>;

export function buildReconcileCheck(input: {
  ynabAccountId: string;
  provider: string;
  now: number;
  window: { start: string; end: string };
  balance: ProviderBalance;
  ynabClearedMilli: number;
  providerRows: ProviderTransaction[];
  /**
   * The account's rows from window.start − HISTORY_LOOKBACK_DAYS; for a `bill` basis the whole
   * history.
   */
  ynabRows: YnabTransaction[];
  decisions: DecisionLookup;
  directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  /** A `bill` basis only: the card's bills, its off-cycle debits and today's Israel date. */
  bills?: readonly ProviderBill[];
  offCycleDebits?: readonly ProviderOffCycleDebit[];
  today?: string;
}): ReconcileCheck {
  const { window } = input;
  const billFields = input.balance.basis === 'bill' ? billFieldsOf(input) : NO_BILL;
  return {
    schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
    ynabAccountId: input.ynabAccountId,
    provider: input.provider,
    checkedAt: new Date(input.now).toISOString(),
    window: { start: window.start, end: window.end },
    basis: input.balance.basis,
    providerBalanceMilli:
      input.balance.basis === 'bill'
        ? billBalanceMilli(billFields.bill)
        : input.balance.expectedClearedMilli,
    balanceDate: input.balance.balanceDate,
    ...billFields,
    ynabClearedAtCheck: input.ynabClearedMilli,
    ...compareRows(input),
    source: checkSource(
      input,
      input.providerRows.map((tx) => input.directives.get(tx))
    ),
  };
}

/** What a check stores of the provider's side; a row with no directive is `regular`. */
function checkSource(
  input: {
    balance: ProviderBalance;
    providerRows: ProviderTransaction[];
    bills?: readonly ProviderBill[];
    offCycleDebits?: readonly ProviderOffCycleDebit[];
  },
  directives: readonly (ResolvedRowDirective | undefined)[]
): CheckSource {
  return {
    rows: input.providerRows,
    directives: input.providerRows.map((_tx, i) => directives[i] ?? { kind: 'regular' }),
    ...(input.balance.basis === 'bill'
      ? {
          bills: [...(input.bills ?? [])],
          offCycleDebits: [...(input.offCycleDebits ?? [])],
        }
      : {}),
  };
}

/**
 * The bank's half of a check, saved by a sync: the balance or the bills and the rows, compared with
 * nothing yet. `rematchCheck` makes it the check a check job would have stored; until then its
 * lists and bill fields are empty, which says nothing about the account.
 */
export function syncedCheck(input: {
  ynabAccountId: string;
  provider: string;
  now: number;
  window: { start: string; end: string };
  balance: ProviderBalance;
  ynabClearedMilli: number;
  providerRows: ProviderTransaction[];
  /** One per row, index-aligned with `providerRows`. */
  directives: ResolvedRowDirective[];
  /** A `bill` basis only: the card's bills and its off-cycle debits. */
  bills?: ProviderBill[];
  offCycleDebits?: ProviderOffCycleDebit[];
}): ReconcileCheck {
  const { balance, window } = input;
  return {
    schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
    ynabAccountId: input.ynabAccountId,
    provider: input.provider,
    checkedAt: new Date(input.now).toISOString(),
    window: { start: window.start, end: window.end },
    basis: balance.basis,
    // Which bill the rows add up to is not known before they are compared.
    providerBalanceMilli: balance.basis === 'bill' ? null : balance.expectedClearedMilli,
    balanceDate: balance.balanceDate,
    ...NO_BILL,
    ynabClearedAtCheck: input.ynabClearedMilli,
    atSourceNotInYnab: [],
    clearedInYnabNotAtSource: [],
    pendingAtSource: [],
    completedAtSourceUnclearedInYnab: [],
    transfersNotChecked: 0,
    source: checkSource(input, input.directives),
    savedBy: 'sync',
  };
}

type BillFields = Pick<
  ReconcileCheck,
  | 'bill'
  | 'billCandidates'
  | 'reconcileIds'
  | 'laterBillReconciledIds'
  | 'laterBillCleared'
  | 'paymentsNotCleared'
  | 'paymentsToClear'
>;

/** The bill fields of a check that compared no bill: another basis, or not compared yet. */
const NO_BILL: BillFields = {
  bill: null,
  billCandidates: [],
  reconcileIds: [],
  laterBillReconciledIds: [],
  laterBillCleared: 0,
  paymentsNotCleared: 0,
  paymentsToClear: [],
};

/** What a `bill` check's rows must sum to: the bill, signed as YNAB signs a card. */
function billBalanceMilli(bill: CheckedBill | null): number | null {
  return bill === null ? null : 0 - bill.amountMilli;
}

/**
 * The bill fields of a `bill` check: the card's bills against YNAB's rows (`evaluateBills`).
 * `providerRows` must be this card's rows only (the caller's fetched account, never a login's).
 */
function billFieldsOf(input: {
  provider: string;
  window: { start: string; end: string };
  providerRows: ProviderTransaction[];
  ynabRows: YnabTransaction[];
  decisions: DecisionLookup;
  directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  bills?: readonly ProviderBill[];
  offCycleDebits?: readonly ProviderOffCycleDebit[];
  today?: string;
}): BillFields {
  const evaluation = evaluateBills({
    provider: input.provider,
    bills: input.bills ?? [],
    offCycleDebits: input.offCycleDebits ?? [],
    today: input.today ?? input.window.end,
    windowStart: input.window.start,
    providerRows: input.providerRows,
    ynabRows: input.ynabRows,
    decisions: input.decisions,
    directives: input.directives,
  });
  const { chosen } = evaluation;
  return {
    bill:
      chosen?.upToMilli === null || chosen === null
        ? null
        : {
            billingDate: chosen.billingDate,
            amountMilli: chosen.amountMilli,
            upToMilli: chosen.upToMilli,
          },
    billCandidates: evaluation.candidates,
    reconcileIds: evaluation.reconcileIds,
    laterBillReconciledIds: evaluation.laterBillReconciledIds,
    laterBillCleared: evaluation.laterBillCleared,
    paymentsNotCleared: evaluation.paymentsNotCleared,
    paymentsToClear: evaluation.paymentsToClear,
  };
}

/**
 * The same check compared again: its stored provider rows (under the rule directives they had at
 * check time) against YNAB's rows read now and the ledger as it is now. The row lists are matched
 * again. A `bill` check that stored its bills also gets its bill fields and balance again, from
 * the bills picked as of the check's own Israel day; `ynabRows` must then be the account's whole
 * history. Another basis ignores rows older than the lookback before its window, whatever it is
 * handed. The window and the time stay the check's own. A check stored without its rows is
 * returned as it was.
 */
export function rematchCheck(
  check: ReconcileCheck,
  ynabRows: YnabTransaction[],
  decisions: DecisionLookup
): ReconcileCheck {
  const { source } = check;
  if (source === undefined) return check;
  const directives = new Map<ProviderTransaction, ResolvedRowDirective>();
  source.rows.forEach((tx, i) => {
    const directive = source.directives[i];
    if (directive !== undefined) directives.set(tx, directive);
  });
  let rows = ynabRows;
  if (check.basis !== 'bill') {
    const since = addDaysYmd(check.window.start, -HISTORY_LOOKBACK_DAYS);
    rows = ynabRows.filter((row) => row.date >= since);
  }
  const input = {
    ynabAccountId: check.ynabAccountId,
    provider: check.provider,
    window: check.window,
    providerRows: source.rows,
    ynabRows: rows,
    decisions,
    directives,
  };
  const again = { ...check, ...compareRows(input) };
  if (check.basis !== 'bill' || source.bills === undefined) return again;
  const billFields = billFieldsOf({
    ...input,
    bills: source.bills,
    offCycleDebits: source.offCycleDebits ?? [],
    today: israelYmd(Date.parse(check.checkedAt)),
  });
  return { ...again, ...billFields, providerBalanceMilli: billBalanceMilli(billFields.bill) };
}

function compareRows(input: {
  ynabAccountId: string;
  provider: string;
  window: { start: string; end: string };
  providerRows: ProviderTransaction[];
  ynabRows: YnabTransaction[];
  decisions: DecisionLookup;
  directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
}): CheckLists {
  const { window, decisions, directives } = input;
  const result = matchTransactions(input.providerRows, input.ynabRows, {
    provider: input.provider,
    decisions,
    directives,
    exactOnly: true,
  });

  const pendingAtSource: CheckRow[] = [];
  const completedAtSourceUnclearedInYnab: CheckRow[] = [];
  const claimed = new Set<string>();
  for (const pair of [...result.matchedTransactions, ...result.pendingMatches]) {
    claimed.add(pair.ynab.id);
    if (pair.provider.pending && pair.ynab.cleared === 'cleared') {
      pendingAtSource.push(ynabCheckRow(pair.ynab, pair.provider.description));
    } else if (!pair.provider.pending && pair.ynab.cleared === 'uncleared') {
      completedAtSourceUnclearedInYnab.push(ynabCheckRow(pair.ynab, pair.provider.description));
    }
  }

  const atSourceNotInYnab = result.newTransactions.map((tx): CheckRow => {
    const row: CheckRow = {
      date: tx.date,
      amountMilli: toMilliunits(tx.amount),
      payee: tx.description,
    };
    if (isIgnoredBankRow(decisions, input.ynabAccountId, tx)) row.label = 'ignored';
    else if (directives.get(tx)?.kind === 'skip') row.label = 'skippedByRule';
    return row;
  });

  const firstJudgedDate = addDaysYmd(window.start, RECONCILE_EDGE_MARGIN_DAYS);
  const clearedInYnabNotAtSource: CheckRow[] = [];
  let transfersNotChecked = 0;
  for (const ynab of input.ynabRows) {
    if (claimed.has(ynab.id) || ynab.cleared !== 'cleared') continue;
    if (ynab.date < firstJudgedDate || ynab.date > window.end) continue;
    if (ynab.transfer_account_id) transfersNotChecked += 1;
    else clearedInYnabNotAtSource.push(ynabCheckRow(ynab, ynab.payee_name ?? ''));
  }

  return {
    atSourceNotInYnab,
    clearedInYnabNotAtSource,
    pendingAtSource,
    completedAtSourceUnclearedInYnab,
    transfersNotChecked,
  };
}

function ynabCheckRow(ynab: YnabTransaction, payee: string): CheckRow {
  return { ynabId: ynab.id, date: ynab.date, amountMilli: ynab.amount, payee };
}

/** How far ahead of now a check's time may be before it is no longer trusted (clock drift). */
const CHECK_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * The one freshness rule: the time parses, is at most `CHECK_FRESH_MS` old, and is not more than
 * the clock-skew allowance ahead of `now` (a clock set wrong). `reconcileState` and the reconcile
 * commit both use it.
 */
export function isCheckFresh(checkedAt: string, now: number): boolean {
  const at = Date.parse(checkedAt);
  if (Number.isNaN(at)) return false;
  return now - at <= CHECK_FRESH_MS && at - now <= CHECK_CLOCK_SKEW_MS;
}

/**
 * `waitingReview`: the account's last sync has rows a person has not imported or ignored, so its
 * balance cannot match yet and is not compared.
 */
export type ReconcileState =
  'notChecked' | 'stale' | 'waitingReview' | 'noBalance' | 'matches' | 'mismatch' | 'reconciled';

/**
 * What a reconcile commit leaves behind (`data/reconcile/reconciled/<id>.json`, DECISIONS #157):
 * when it ran and the cleared balance it reconciled. It lives here, not in the I/O module, so
 * client bundles never import `node:`.
 */
export interface ReconcileRecord {
  schemaVersion: 1;
  ynabAccountId: string;
  /** ISO instant. */
  reconciledAt: string;
  clearedBalanceMilli: number;
  /** A bill reconcile only: the Israel date of the bill it reconciled to (YYYY-MM-DD). */
  billingDate?: string;
}

/**
 * Whether a bill check agrees with the bill a reconcile recorded: it compares that same bill, the
 * rows up to it add up to it exactly, and no payment waits to be cleared. False for a check with
 * no bill, or a record that names none.
 */
export function agreesWithBill(
  check: Pick<ReconcileCheck, 'bill' | 'paymentsToClear'>,
  recorded: { billingDate?: string | null | undefined }
): boolean {
  return (
    check.bill !== null &&
    check.bill.billingDate === recorded.billingDate &&
    check.bill.upToMilli + check.bill.amountMilli === 0 &&
    check.paymentsToClear.length === 0
  );
}

/**
 * One account's state: the stored check against YNAB's cleared balance read now. A record whose
 * balance still equals the live one, and that is not older than the check, says `reconciled`
 * (the check itself may be stale or absent by then); a newer check or a moved balance falls back
 * to the check's own state. A card checked by its bill has its own rule (`billState`).
 *
 * A sync saves a newer check every time, so one that found nothing new must not undo
 * `reconciled`: a `savedBy: 'sync'` check newer than the record keeps it while the bank's balance,
 * the record's and the live one are all equal. No row is needed to know that, so it holds for a
 * stale check too.
 *
 * The order is `reconciled`, `notChecked`, `stale`, `waitingReview`, then what the check says.
 */
export function reconcileState(input: {
  check: ReconcileCheck | null;
  record: ReconcileRecord | null;
  liveClearedMilli: number;
  now: number;
  /** The check was compared with YNAB's rows again just now (`rematchCheck`), not as stored. */
  comparedAgain: boolean;
  /** The account's waiting review session still has rows, so they are not in YNAB yet. */
  waitingRows?: boolean;
}): { state: ReconcileState; differenceMilli: number | null } {
  const { check, record } = input;
  if (check?.basis === 'bill' || (check === null && record?.billingDate !== undefined)) {
    return billState({ ...input, check, record });
  }
  if (record !== null && input.liveClearedMilli === record.clearedBalanceMilli) {
    const reconciledAt = Date.parse(record.reconciledAt);
    if (!Number.isNaN(reconciledAt)) {
      const checkedAt = check === null ? Number.NEGATIVE_INFINITY : Date.parse(check.checkedAt);
      const newer = check === null || Number.isNaN(checkedAt) || reconciledAt >= checkedAt;
      const syncAgrees =
        check?.savedBy === 'sync' && check.providerBalanceMilli === input.liveClearedMilli;
      if (newer || syncAgrees) {
        return { state: 'reconciled', differenceMilli: 0 };
      }
    }
  }
  if (check === null) return { state: 'notChecked', differenceMilli: null };
  if (!isCheckFresh(check.checkedAt, input.now)) return { state: 'stale', differenceMilli: null };
  if (input.waitingRows === true) return { state: 'waitingReview', differenceMilli: null };
  if (check.providerBalanceMilli === null) return { state: 'noBalance', differenceMilli: null };
  const differenceMilli = input.liveClearedMilli - check.providerBalanceMilli;
  return { state: differenceMilli === 0 ? 'matches' : 'mismatch', differenceMilli };
}

/**
 * A bill check's state (decision 0163): its record counts only with a billing date, and the live
 * balance is never compared; the bill and the rows up to it are what must agree.
 *
 * A newer record says `reconciled` on its own only when the check was not compared with YNAB again
 * (stale, YNAB not read, stored without its bills): its figures are then from before the
 * reconcile. One compared again must agree with the recorded bill (`agreesWithBill`); otherwise it
 * has something new to say, the next bill or a row changed since, and its own state is the answer.
 *
 * An older record holds only against a check a sync saved, compared again just now: it agrees with
 * the recorded bill and leaves no row to lock. One not compared (stale, rows waiting for review)
 * has nothing to say about the card's rows, so it never does.
 */
function billState(input: {
  check: ReconcileCheck | null;
  record: ReconcileRecord | null;
  now: number;
  comparedAgain: boolean;
  waitingRows?: boolean;
}): { state: ReconcileState; differenceMilli: number | null } {
  const { check, record, now, comparedAgain } = input;
  if (record?.billingDate !== undefined) {
    const reconciledAt = Date.parse(record.reconciledAt);
    if (!Number.isNaN(reconciledAt)) {
      const checkedAt = check === null ? Number.NEGATIVE_INFINITY : Date.parse(check.checkedAt);
      const newer = check === null || Number.isNaN(checkedAt) || reconciledAt >= checkedAt;
      const agrees = comparedAgain && check !== null && agreesWithBill(check, record);
      const contradicted = comparedAgain && check !== null && !agrees;
      const syncAgrees = agrees && check.savedBy === 'sync' && check.reconcileIds.length === 0;
      if ((newer && !contradicted) || syncAgrees) {
        return { state: 'reconciled', differenceMilli: 0 };
      }
    }
  }
  if (check === null) return { state: 'notChecked', differenceMilli: null };
  if (!isCheckFresh(check.checkedAt, now)) return { state: 'stale', differenceMilli: null };
  if (input.waitingRows === true) return { state: 'waitingReview', differenceMilli: null };
  if (check.bill === null) return { state: 'noBalance', differenceMilli: null };
  // The payments still to clear count: the bill matches once a person clears them.
  const pendingMilli = check.paymentsToClear.reduce((sum, p) => sum + p.amountMilli, 0);
  const differenceMilli = check.bill.upToMilli + pendingMilli + check.bill.amountMilli;
  return { state: differenceMilli === 0 ? 'matches' : 'mismatch', differenceMilli };
}

const BASES: ReadonlySet<string> = new Set(Object.values(BALANCE_BASIS));
const isString = (v: unknown): v is string => typeof v === 'string';
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNullable = (v: unknown, test: (x: unknown) => boolean): boolean => v === null || test(v);

function isCheckRow(value: unknown): value is CheckRow {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    isString(r['date']) &&
    isNumber(r['amountMilli']) &&
    isString(r['payee']) &&
    (r['ynabId'] === undefined || isString(r['ynabId'])) &&
    (r['label'] === undefined || r['label'] === 'ignored' || r['label'] === 'skippedByRule')
  );
}

const isRowList = (v: unknown): boolean => Array.isArray(v) && v.every(isCheckRow);
const isOptional = (v: unknown, test: (x: unknown) => boolean): boolean =>
  v === undefined || test(v);

function isProviderRow(value: unknown): value is ProviderTransaction {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    isString(r['date']) &&
    isNumber(r['amount']) &&
    isString(r['description']) &&
    (r['type'] === 'normal' || r['type'] === 'installments') &&
    isOptional(r['memo'], isString) &&
    isOptional(r['identifier'], isString) &&
    isOptional(r['providerCategory'], isString) &&
    (r['pending'] === undefined || r['pending'] === true) &&
    isOptional(r['billingDate'], isString)
  );
}

function isDirective(value: unknown): value is ResolvedRowDirective {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  const memoOk = isOptional(d['memo'], isString);
  switch (d['kind']) {
    case 'transfer':
      return (
        isString(d['transferPayeeId']) &&
        isString(d['transferAccountId']) &&
        isString(d['transferAccountName'])
      );
    case 'skip':
      return isString(d['reason']);
    case 'payee':
      return isString(d['payee']) && memoOk;
    case 'category':
      return isString(d['categoryName']) && memoOk;
    case 'regular':
      return memoOk;
    default:
      return false;
  }
}

function isProviderBill(value: unknown): value is ProviderBill {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as Record<string, unknown>;
  return (
    isString(b['billingDate']) &&
    isNumber(b['shekel']) &&
    isNumber(b['dollar']) &&
    isNumber(b['euro'])
  );
}

function isOffCycleDebit(value: unknown): value is ProviderOffCycleDebit {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return isString(d['date']) && isNumber(d['shekel']);
}

function isCheckSource(value: unknown): value is CheckSource {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  const rows = s['rows'];
  const directives = s['directives'];
  return (
    Array.isArray(rows) &&
    Array.isArray(directives) &&
    rows.length === directives.length &&
    rows.every(isProviderRow) &&
    directives.every(isDirective) &&
    isOptional(s['bills'], (v) => isList(v, isProviderBill)) &&
    isOptional(s['offCycleDebits'], (v) => isList(v, isOffCycleDebit))
  );
}

const isStringList = (v: unknown): boolean => Array.isArray(v) && v.every(isString);

function isCheckedBill(value: unknown): value is CheckedBill {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as Record<string, unknown>;
  return isString(b['billingDate']) && isNumber(b['amountMilli']) && isNumber(b['upToMilli']);
}

function isBillCandidate(value: unknown): value is BillCandidate {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    isString(c['billingDate']) &&
    isNumber(c['amountMilli']) &&
    isNullable(c['upToMilli'], isNumber) &&
    isNumber(c['pendingPaymentsMilli']) &&
    (c['skipped'] === undefined || c['skipped'] === 'foreignCurrency')
  );
}

function isPaymentToClear(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    isString(p['id']) && isString(p['date']) && isNumber(p['amountMilli']) && isString(p['payee'])
  );
}

function isReconcileId(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return isString(r['id']) && isNumber(r['amountMilli']);
}

const isList = (v: unknown, test: (x: unknown) => boolean): boolean =>
  Array.isArray(v) && v.every(test);

/** True for a stored check this version wrote; any other shape or schema version is refused. */
export function isReconcileCheck(value: unknown): value is ReconcileCheck {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  const window = c['window'] as Record<string, unknown> | null | undefined;
  return (
    c['schemaVersion'] === RECONCILE_CHECK_SCHEMA_VERSION &&
    isString(c['ynabAccountId']) &&
    isString(c['provider']) &&
    isString(c['checkedAt']) &&
    typeof window === 'object' &&
    window !== null &&
    isString(window['start']) &&
    isString(window['end']) &&
    BASES.has(String(c['basis'])) &&
    isNullable(c['providerBalanceMilli'], isNumber) &&
    isNullable(c['balanceDate'], isString) &&
    isNullable(c['bill'], isCheckedBill) &&
    isList(c['billCandidates'], isBillCandidate) &&
    isList(c['reconcileIds'], isReconcileId) &&
    isStringList(c['laterBillReconciledIds']) &&
    isNumber(c['laterBillCleared']) &&
    isNumber(c['paymentsNotCleared']) &&
    isList(c['paymentsToClear'], isPaymentToClear) &&
    isNumber(c['ynabClearedAtCheck']) &&
    isRowList(c['atSourceNotInYnab']) &&
    isRowList(c['clearedInYnabNotAtSource']) &&
    isRowList(c['pendingAtSource']) &&
    isRowList(c['completedAtSourceUnclearedInYnab']) &&
    isNumber(c['transfersNotChecked']) &&
    isOptional(c['source'], isCheckSource) &&
    isOptional(c['savedBy'], (v) => v === 'sync') &&
    isOptional(c['sessionId'], isString)
  );
}

/** True for a record this version wrote; any other shape or schema version is refused. */
export function isReconcileRecord(value: unknown): value is ReconcileRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r['schemaVersion'] === 1 &&
    isString(r['ynabAccountId']) &&
    isString(r['reconciledAt']) &&
    isNumber(r['clearedBalanceMilli']) &&
    isOptional(r['billingDate'], isString)
  );
}

/** The bases a version 1 check file can carry and be read as a version 2 one. */
const V1_UPGRADABLE_BASES: ReadonlySet<string> = new Set<BalanceBasis>([
  'bankBalance',
  'creditUsed',
]);

/**
 * A stored check as a version 2 one: a version 2 file as it is, a version 1 file of a bank or
 * Max check with the empty bill fields, and null for anything else. A version 1 file of any
 * other basis (`cardList`, `nextCharge`, which no longer exist, or `bill`, which version 1 never
 * wrote) compared something this version cannot judge, so it is no check, never upgraded.
 */
export function upgradeReconcileCheck(value: unknown): ReconcileCheck | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v['schemaVersion'] === RECONCILE_CHECK_SCHEMA_VERSION) {
    const filled = withBillDefaults(v);
    return isReconcileCheck(filled) ? filled : null;
  }
  if (v['schemaVersion'] !== 1 || !V1_UPGRADABLE_BASES.has(String(v['basis']))) return null;
  const upgraded: unknown = { ...v, ...NO_BILL, schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION };
  return isReconcileCheck(upgraded) ? upgraded : null;
}

/** A version 1 check of a basis this version cannot judge: no check by rule, not a damaged file. */
export function isOutdatedCheck(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v['schemaVersion'] === 1 && !V1_UPGRADABLE_BASES.has(String(v['basis']));
}

/**
 * A version 2 file written before `paymentsToClear` and each candidate's `pendingPaymentsMilli`
 * were kept: no payment to clear, and none pending. The version does not change.
 */
function withBillDefaults(v: Record<string, unknown>): Record<string, unknown> {
  const candidates = v['billCandidates'];
  return {
    ...v,
    paymentsToClear: v['paymentsToClear'] ?? [],
    billCandidates: Array.isArray(candidates)
      ? candidates.map((c: unknown) =>
          typeof c === 'object' && c !== null && !('pendingPaymentsMilli' in c)
            ? { ...c, pendingPaymentsMilli: 0 }
            : c
        )
      : candidates,
  };
}
