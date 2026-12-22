/**
 * The pure rules of a reconcile commit (DECISIONS #157): the exact gate that decides whether an
 * account may be marked reconciled, which ids that touches, and which ids a person may mark
 * uncleared or cleared. Nothing here reads a file, a clock or YNAB; the app service reads the
 * live rows and calls these. Amounts are milliunits.
 */
import type { ReconcileCheck } from './reconcile-check.js';

/** Transactions per bulk PATCH. */
export const RECONCILE_PATCH_CHUNK = 200;
/** Most ids one cleared-route request may carry. */
export const MAX_CLEARED_IDS = 200;

/**
 * The `since_date` of every account read the commit and cleared routes make. With none, YNAB
 * lists only the last year (its documented default since API v1.85; measured 2026-12-21: 347 of
 * 2201 rows) while `cleared_balance` counts them all, so the gate's sum came up short and refused
 * (DECISIONS #157).
 */
export const YNAB_FULL_HISTORY_SINCE = '1970-01-01';

/** YNAB's `cleared` values (mirrors the YNAB client's type; src/sync does not import it). */
export type ReconcileCleared = 'cleared' | 'uncleared' | 'reconciled';

/** The slice of a YNAB transaction the rules read. */
export interface ReconcileTxn {
  id: string;
  cleared: ReconcileCleared;
  amount: number;
  deleted: boolean;
}

export type CommitRefusal = 'balanceMismatch' | 'sumMismatch';

/**
 * The gate: YNAB's account `cleared_balance` must equal the expected (provider) balance, and the
 * non-deleted `cleared` + `reconciled` amounts must sum to it exactly. A split parent counts its
 * own `amount` once (subtransactions are not in the list). On success, the ids to reconcile are
 * the non-deleted `cleared` rows, in input order.
 */
export function planReconcile(input: {
  transactions: readonly ReconcileTxn[];
  accountClearedMilli: number;
  expectedMilli: number;
}): { kind: 'ok'; ids: string[] } | { kind: 'refused'; reason: CommitRefusal } {
  if (input.accountClearedMilli !== input.expectedMilli) {
    return { kind: 'refused', reason: 'balanceMismatch' };
  }
  let sum = 0;
  const ids: string[] = [];
  for (const t of input.transactions) {
    if (t.deleted) continue;
    if (t.cleared === 'cleared') {
      sum += t.amount;
      ids.push(t.id);
    } else if (t.cleared === 'reconciled') {
      sum += t.amount;
    }
  }
  if (sum !== input.expectedMilli) return { kind: 'refused', reason: 'sumMismatch' };
  return { kind: 'ok', ids };
}

export type BillCommitRefusal = 'billRowsChanged' | 'paymentNotCleared' | 'sumMismatch';

/**
 * The bill-basis gate: a card checked against its bill. The reconciled rows (less those a later
 * bill already reconciled), plus the chosen bill rows (`reconcileIds`) and the card payments the
 * bill waits for (`paymentsToClear`), must sum to the provider balance (minus the bill) exactly;
 * `cleared_balance` is not read and a `null` balance never matches. A split parent counts once,
 * at its own amount. Checked in order: a bill row or payment missing, deleted or of another
 * amount, or a bill row `uncleared` (`billRowsChanged`); a row already `reconciled` at its stored
 * amount is done: it counts through the reconciled sum and is not listed; a payment still `uncleared` (`paymentNotCleared`); the sum (`sumMismatch`).
 * On success the ids are the bill rows then the payments, each once.
 */
export function planBillReconcile(input: {
  transactions: readonly ReconcileTxn[];
  check: Pick<
    ReconcileCheck,
    'reconcileIds' | 'laterBillReconciledIds' | 'providerBalanceMilli' | 'paymentsToClear'
  >;
}): { kind: 'ok'; ids: string[] } | { kind: 'refused'; reason: BillCommitRefusal } {
  const { check } = input;
  const live = new Map<string, ReconcileTxn>();
  for (const t of input.transactions) if (!t.deleted) live.set(t.id, t);

  // A stored row that is `reconciled` at its stored amount is done already (a second click, or a
  // retry after a run that stopped part-way): it counts through the reconciled sum below and is
  // not listed. Any other change, or a `reconcileIds` row that is `uncleared`, is refused.
  for (const r of check.reconcileIds) {
    const t = live.get(r.id);
    if (t?.amount !== r.amountMilli || t.cleared === 'uncleared') {
      return { kind: 'refused', reason: 'billRowsChanged' };
    }
  }
  for (const p of check.paymentsToClear) {
    const t = live.get(p.id);
    if (t?.amount !== p.amountMilli) return { kind: 'refused', reason: 'billRowsChanged' };
  }
  for (const p of check.paymentsToClear) {
    if (live.get(p.id)?.cleared === 'uncleared') {
      return { kind: 'refused', reason: 'paymentNotCleared' };
    }
  }

  const ids = [
    ...new Set([...check.reconcileIds.map((r) => r.id), ...check.paymentsToClear.map((p) => p.id)]),
  ].filter((id) => live.get(id)?.cleared !== 'reconciled');
  const later = new Set(check.laterBillReconciledIds);
  let sum = 0;
  for (const t of live.values()) {
    if (t.cleared === 'reconciled' && !later.has(t.id)) sum += t.amount;
  }
  for (const id of ids) sum += live.get(id)?.amount ?? 0;
  if (check.providerBalanceMilli === null || sum !== check.providerBalanceMilli) {
    return { kind: 'refused', reason: 'sumMismatch' };
  }
  return { kind: 'ok', ids };
}

export type ClearedRefusal = 'empty' | 'tooMany' | 'notInCheck' | 'notInExpectedState';

/** The refusals that need no read of YNAB: no ids, or more than the cap (counted before de-duplicating). */
export function clearedIdsRefusal(ids: readonly string[]): 'empty' | 'tooMany' | null {
  if (new Set(ids).size === 0) return 'empty';
  if (ids.length > MAX_CLEARED_IDS) return 'tooMany';
  return null;
}

/**
 * Which ids may change `cleared`: to `uncleared` only a row the check listed as cleared in YNAB
 * but not at the source, or pending at the source, and still `cleared` now; to `cleared` only a
 * row listed as completed at the source but uncleared in YNAB, or a card payment its bill waits
 * for (`paymentsToClear`), and still `uncleared` now. A
 * `reconciled`, deleted or missing row is never accepted. Repeated ids count once.
 */
export function planClearedChange(input: {
  check: ReconcileCheck;
  ids: readonly string[];
  target: 'uncleared' | 'cleared';
  live: readonly ReconcileTxn[];
}): { kind: 'ok'; ids: string[] } | { kind: 'refused'; reason: ClearedRefusal } {
  const sizeRefusal = clearedIdsRefusal(input.ids);
  if (sizeRefusal) return { kind: 'refused', reason: sizeRefusal };
  const ids = [...new Set(input.ids)];

  const lists =
    input.target === 'uncleared'
      ? [input.check.clearedInYnabNotAtSource, input.check.pendingAtSource]
      : [input.check.completedAtSourceUnclearedInYnab];
  const allowed = new Set<string>();
  for (const list of lists) {
    for (const row of list) if (row.ynabId !== undefined) allowed.add(row.ynabId);
  }
  if (input.target === 'cleared') for (const p of input.check.paymentsToClear) allowed.add(p.id);
  if (!ids.every((id) => allowed.has(id))) return { kind: 'refused', reason: 'notInCheck' };

  const from: ReconcileCleared = input.target === 'uncleared' ? 'cleared' : 'uncleared';
  const liveById = new Map(input.live.map((t) => [t.id, t]));
  for (const id of ids) {
    const t = liveById.get(id);
    if (t === undefined || t.deleted || t.cleared !== from) {
      return { kind: 'refused', reason: 'notInExpectedState' };
    }
  }
  return { kind: 'ok', ids };
}

/** Consecutive pieces of at most `size` items. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1)
    throw new RangeError('chunk size must be an integer ≥ 1');
  const parts: T[][] = [];
  for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));
  return parts;
}
