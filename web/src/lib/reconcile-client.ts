/**
 * The browser's one reader of `GET /api/reconcile` and its one caller of the two reconcile POST
 * routes (DECISIONS #157), shared by the dashboard (chips, "Reconcile all matching") and the
 * reconcile page. It fetches, tells a refusal (the route's 409 carries a configuration message)
 * from a failure, and checks the shape of every view before a screen reads it. Client-safe:
 * `reconcile-status.ts` reaches Node fs, so only its TYPES are imported here.
 */
import type { ReconcileAccountView } from '@/lib/reconcile-status';
import type { ReconcileCheck } from '@sync/reconcile-check';
import { apiFetch, failureText, withReference } from './api-fetch';

export type ReconcileLoad =
  | { ok: true; accounts: ReconcileAccountView[] }
  /** `message` is the route's own text for a 409; any other failure has none to show. */
  | { ok: false; status: number; message: string | null };

const STATES: ReadonlySet<string> = new Set([
  'matches',
  'mismatch',
  'noBalance',
  'stale',
  'notChecked',
  'waitingReview',
  'reconciled',
]);
const BASES: ReadonlySet<string> = new Set(['bankBalance', 'bill', 'creditUsed']);
const LISTS = [
  'atSourceNotInYnab',
  'clearedInYnabNotAtSource',
  'pendingAtSource',
  'completedAtSourceUnclearedInYnab',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isRows = (v: unknown): boolean =>
  Array.isArray(v) &&
  (v as unknown[]).every(
    (r) =>
      isRecord(r) &&
      typeof r.date === 'string' &&
      typeof r.amountMilli === 'number' &&
      typeof r.payee === 'string'
  );

const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
/** A flag the server sends only when it is set. */
const isFlag = (v: unknown): boolean => v === undefined || typeof v === 'boolean';
const isNumberOrNull = (v: unknown): boolean => v === null || isCount(v);

/** A card payment the bill waits for: its YNAB id, date, amount and payee. */
const isPaymentToClear = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.id === 'string' &&
  typeof v.date === 'string' &&
  isCount(v.amountMilli) &&
  typeof v.payee === 'string';

/** A bill the check compared: its date, the bill and YNAB's rows up to it. */
const isBill = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.billingDate === 'string' &&
  isCount(v.amountMilli) &&
  isCount(v.upToMilli);

/** One bill the check could compare; `upToMilli` is null when it was skipped. */
const isBillCandidate = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.billingDate === 'string' &&
  isCount(v.amountMilli) &&
  isNumberOrNull(v.upToMilli) &&
  isCount(v.pendingPaymentsMilli) &&
  (v.skipped === undefined || v.skipped === 'foreignCurrency');

const isBillCandidates = (v: unknown): boolean =>
  Array.isArray(v) && (v as unknown[]).every(isBillCandidate);

/** A stored check the page can render: its fields have the types the page reads them as. */
function isCheck(v: unknown): boolean {
  if (!isRecord(v)) return false;
  const window = v.window;
  return (
    typeof v.checkedAt === 'string' &&
    typeof v.basis === 'string' &&
    BASES.has(v.basis) &&
    (v.providerBalanceMilli === null || typeof v.providerBalanceMilli === 'number') &&
    typeof v.transfersNotChecked === 'number' &&
    (v.bill === null || isBill(v.bill)) &&
    isBillCandidates(v.billCandidates) &&
    isCount(v.laterBillCleared) &&
    isCount(v.paymentsNotCleared) &&
    Array.isArray(v.paymentsToClear) &&
    (v.paymentsToClear as unknown[]).every(isPaymentToClear) &&
    isCount(v.ynabClearedAtCheck) &&
    isRecord(window) &&
    typeof window.start === 'string' &&
    typeof window.end === 'string' &&
    LISTS.every((list) => isRows(v[list])) &&
    (v.savedBy === undefined || v.savedBy === 'sync')
  );
}

function isView(v: unknown): v is ReconcileAccountView {
  return (
    isRecord(v) &&
    typeof v.ynabAccountId === 'string' &&
    typeof v.ynabAccountName === 'string' &&
    typeof v.provider === 'string' &&
    typeof v.state === 'string' &&
    STATES.has(v.state) &&
    (v.differenceMilli === null || typeof v.differenceMilli === 'number') &&
    typeof v.liveClearedMilli === 'number' &&
    (v.reconciledAt === null || typeof v.reconciledAt === 'string') &&
    (v.billingDate === null || typeof v.billingDate === 'string') &&
    (v.bill === null || isBill(v.bill)) &&
    isBillCandidates(v.billCandidates) &&
    isCount(v.laterBillCleared) &&
    isCount(v.laterBillReconciled) &&
    isCount(v.reconcileCount) &&
    isCount(v.paymentsNotCleared) &&
    isFlag(v.notCompared) &&
    isFlag(v.listsNotCompared) &&
    isFlag(v.readFailed) &&
    isFlag(v.laterSync) &&
    isFlag(v.shortWindow) &&
    isFlag(v.waitingRows) &&
    (v.check === null || isCheck(v.check))
  );
}

/** The views in a `GET /api/reconcile` body; an entry of any other shape is dropped. */
export function parseReconcileViews(body: unknown): ReconcileAccountView[] {
  if (!isRecord(body) || !Array.isArray(body.accounts)) return [];
  return (body.accounts as unknown[]).filter(isView);
}

/**
 * Read `GET /api/reconcile`, for every account or for `accountId` alone. Never throws: a network
 * failure is `{ ok: false, status: 0 }`.
 */
export async function loadReconcile(accountId?: string): Promise<ReconcileLoad> {
  try {
    const res = await apiFetch(
      accountId === undefined
        ? '/api/reconcile'
        : `/api/reconcile?accountId=${encodeURIComponent(accountId)}`
    );
    // silent-ok: an answer that is not JSON has no text; the screen words it from the status.
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) return { ok: true, accounts: parseReconcileViews(body) };
    const message =
      res.status === 409 && isRecord(body) && typeof body.error === 'string' && body.error !== ''
        ? body.error
        : null;
    return { ok: false, status: res.status, message };
  } catch {
    return { ok: false, status: 0, message: null };
  }
}

const UNREACHABLE = 'Could not reach the app.';

async function post(
  url: string,
  body: unknown
): Promise<{ ok: boolean; status: number; body: unknown; error: string }> {
  const res = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // silent-ok: an answer that is not JSON has no text; failureText words it from the status.
  const answer: unknown = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body: answer, error: errorText(res, answer) };
}

/** The route's own `error` text, or the fixed one when it sent none. */
function errorText(res: Response, body: unknown): string {
  return isRecord(body) && typeof body.error === 'string' && body.error !== ''
    ? failureText(res, body.error, UNREACHABLE)
    : withReference(UNREACHABLE, res);
}

const fixedCount = (v: unknown, key: string): number =>
  isRecord(v) && typeof v[key] === 'number' ? v[key] : 0;

/** What a person confirmed on a card: always both, so neither is ever sent alone. */
export interface BillConfirmation {
  /** How many rows the page said would lock: the bill's rows and its payments to clear. */
  expectedRows: number;
  /** The bill the page named, by its Israel date (YYYY-MM-DD). */
  expectedBillingDate: string;
}

/**
 * `POST /api/reconcile/<id>`: mark the account's cleared rows reconciled. A card also sends what
 * the page said would happen (`bill`): the server refuses another bill, or more rows. Never throws.
 */
export async function postReconcile(
  accountId: string,
  expectedClearedBalance: number,
  checkedAt: string,
  bill?: BillConfirmation
): Promise<{ ok: true; reconciled: number } | { ok: false; error: string; status: number }> {
  try {
    const r = await post(`/api/reconcile/${encodeURIComponent(accountId)}`, {
      expectedClearedBalance,
      checkedAt,
      ...(bill === undefined
        ? {}
        : { expectedRows: bill.expectedRows, expectedBillingDate: bill.expectedBillingDate }),
    });
    return r.ok
      ? { ok: true, reconciled: fixedCount(r.body, 'reconciled') }
      : { ok: false, error: r.error, status: r.status };
  } catch {
    return { ok: false, error: UNREACHABLE, status: 0 };
  }
}

/** `POST /api/reconcile/<id>/cleared`: mark rows uncleared or cleared. Never throws. */
export async function postClearedChange(
  accountId: string,
  transactionIds: string[],
  cleared: 'uncleared' | 'cleared',
  checkedAt: string
): Promise<{ ok: true; changed: number } | { ok: false; error: string; status: number }> {
  try {
    const r = await post(`/api/reconcile/${encodeURIComponent(accountId)}/cleared`, {
      transactionIds,
      cleared,
      checkedAt,
    });
    return r.ok
      ? { ok: true, changed: fixedCount(r.body, 'changed') }
      : { ok: false, error: r.error, status: r.status };
  } catch {
    return { ok: false, error: UNREACHABLE, status: 0 };
  }
}

/**
 * How many listed rows still differ from the bank: the bank-only, YNAB-only and pending lists,
 * less the YNAB rows this visit already changed. Rows with no `ynabId` cannot be changed here. A ₪0 row cannot keep the balance from
 * matching, so it is never counted.
 */
export function differingRows(
  check: Pick<ReconcileCheck, 'atSourceNotInYnab' | 'clearedInYnabNotAtSource' | 'pendingAtSource'>,
  changedIds: ReadonlySet<string>
): number {
  const left = (rows: ReconcileCheck['atSourceNotInYnab']) =>
    rows.filter((r) => r.amountMilli !== 0 && (r.ynabId === undefined || !changedIds.has(r.ynabId)))
      .length;
  return (
    left(check.atSourceNotInYnab) +
    left(check.clearedInYnabNotAtSource) +
    left(check.pendingAtSource)
  );
}
