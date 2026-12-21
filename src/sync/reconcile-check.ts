/**
 * The reconciliation check, pure: the row diff between a provider's fetched window and the same
 * account in YNAB, and the account's state from one stored check. Nothing here reads a file, a
 * clock or YNAB; the worker builds the check and the app reads it back. Reaches client bundles.
 */
import { addDaysYmd } from './calendar.js';
import { toMilliunits } from './milliunits.js';
import { isIgnoredBankRow } from './match-criteria.js';
import { matchTransactions } from './match-transactions.js';
import type { DecisionLookup } from './sync-decisions.js';
import { BALANCE_BASIS, type BalanceBasis, type ProviderBalance } from './provider-balance.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';

export const RECONCILE_CHECK_SCHEMA_VERSION = 1;
/** How long a stored check stays current. */
export const CHECK_FRESH_MS = 60 * 60_000;
/** YNAB rows this close to the window start are not judged: the provider may not show them. */
export const RECONCILE_EDGE_MARGIN_DAYS = 3;

export interface CheckRow {
  ynabId?: string;
  date: string;
  amountMilli: number;
  payee: string;
  label?: 'ignored' | 'skippedByRule';
}

export interface ReconcileCheck {
  schemaVersion: 1;
  ynabAccountId: string;
  provider: string;
  /** ISO instant. */
  checkedAt: string;
  window: { start: string; end: string };
  basis: BalanceBasis;
  providerBalanceMilli: number | null;
  balanceDate: string | null;
  /** The account's cleared_balance, read in the same job. */
  ynabClearedAtCheck: number;
  atSourceNotInYnab: CheckRow[];
  clearedInYnabNotAtSource: CheckRow[];
  pendingAtSource: CheckRow[];
  completedAtSourceUnclearedInYnab: CheckRow[];
  transfersNotChecked: number;
  /**
   * The provider rows the check compared, each with the rule directive it was matched under
   * (index-aligned), so the lists can be matched again against YNAB as it is now
   * (`rematchCheck`). Absent in a check stored before it was kept. Never sent to a page.
   */
  source?: CheckSource;
}

export interface CheckSource {
  rows: ProviderTransaction[];
  directives: ResolvedRowDirective[];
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
  /** The account's rows from window.start − HISTORY_LOOKBACK_DAYS. */
  ynabRows: YnabTransaction[];
  decisions: DecisionLookup;
  directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
}): ReconcileCheck {
  const { window } = input;
  return {
    schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
    ynabAccountId: input.ynabAccountId,
    provider: input.provider,
    checkedAt: new Date(input.now).toISOString(),
    window: { start: window.start, end: window.end },
    basis: input.balance.basis,
    providerBalanceMilli: input.balance.expectedClearedMilli,
    balanceDate: input.balance.balanceDate,
    ynabClearedAtCheck: input.ynabClearedMilli,
    ...compareRows(input),
    source: {
      rows: input.providerRows,
      directives: input.providerRows.map((tx) => input.directives.get(tx) ?? { kind: 'regular' }),
    },
  };
}

/**
 * The same check with its row lists matched again: its stored provider rows (under the rule
 * directives they had at check time) against YNAB's rows read now and the ledger as it is now.
 * The balance, the window and the time stay the check's own. A check stored without its rows
 * is returned as it was.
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
  return {
    ...check,
    ...compareRows({
      ynabAccountId: check.ynabAccountId,
      provider: check.provider,
      window: check.window,
      providerRows: source.rows,
      ynabRows,
      decisions,
      directives,
    }),
  };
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

export type ReconcileState =
  'notChecked' | 'stale' | 'noBalance' | 'matches' | 'mismatch' | 'reconciled';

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
}

/**
 * One account's state: the stored check against YNAB's cleared balance read now. A record whose
 * balance still equals the live one, and that is not older than the check, says `reconciled`
 * (the check itself may be stale or absent by then); a newer check or a moved balance falls back
 * to the check's own state.
 */
export function reconcileState(input: {
  check: ReconcileCheck | null;
  record: ReconcileRecord | null;
  liveClearedMilli: number;
  now: number;
}): { state: ReconcileState; differenceMilli: number | null } {
  const { check, record } = input;
  if (record !== null && input.liveClearedMilli === record.clearedBalanceMilli) {
    const reconciledAt = Date.parse(record.reconciledAt);
    if (!Number.isNaN(reconciledAt)) {
      const checkedAt = check === null ? Number.NEGATIVE_INFINITY : Date.parse(check.checkedAt);
      if (check === null || Number.isNaN(checkedAt) || reconciledAt >= checkedAt) {
        return { state: 'reconciled', differenceMilli: 0 };
      }
    }
  }
  if (check === null) return { state: 'notChecked', differenceMilli: null };
  if (!isCheckFresh(check.checkedAt, input.now)) return { state: 'stale', differenceMilli: null };
  if (check.providerBalanceMilli === null) return { state: 'noBalance', differenceMilli: null };
  const differenceMilli = input.liveClearedMilli - check.providerBalanceMilli;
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
    (r['pending'] === undefined || r['pending'] === true)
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
    directives.every(isDirective)
  );
}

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
    isNumber(c['ynabClearedAtCheck']) &&
    isRowList(c['atSourceNotInYnab']) &&
    isRowList(c['clearedInYnabNotAtSource']) &&
    isRowList(c['pendingAtSource']) &&
    isRowList(c['completedAtSourceUnclearedInYnab']) &&
    isNumber(c['transfersNotChecked']) &&
    isOptional(c['source'], isCheckSource)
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
    isNumber(r['clearedBalanceMilli'])
  );
}
