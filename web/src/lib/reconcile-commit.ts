/**
 * The two writes a person can start from a balance check (DECISIONS #157): Reconcile, which marks
 * an account's `cleared` YNAB rows `reconciled`, and a change of one listed row to `uncleared` or
 * `cleared`. Each runs under one lock per account: the refusals, one read of YNAB, the PATCH
 * and, when an answer is not verified, a read-back. A card's Reconcile and every row change
 * compare the stored check again (`rematchCheck`) with that same read, so what they judge and
 * write is the check as YNAB is now, never as it was at check time. The rules (the gate, the ids)
 * are pure and live in `@sync/reconcile-commit`; this module reads the world and sends the PATCH.
 *
 * What it never does: send any field but `cleared`, change a `reconciled` row, un-reconcile, or
 * trust a PATCH answer without checking each id in it. The log says which account, what changed and
 * how many rows (DECISIONS #174), never an amount, a balance or a payee; a refusal is recorded with
 * its reason by the route (`observeRoute`).
 */
import path from 'path';
import { isYnabRefusal, type YnabClient } from '@ynab-client';
import type { ClearedPatch, ClearedStatus, Transaction } from '../../../src/ynab/types';
import { isCheckFresh, rematchCheck, type ReconcileCheck } from '@sync/reconcile-check';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  isSafeAccountId,
  readReconcileCheck,
  writeReconcileRecord,
} from '@sync/reconcile-check-io';
import {
  RECONCILE_PATCH_CHUNK,
  chunk,
  planClearedChange,
  clearedIdsRefusal,
  planBillReconcile,
  planReconcile,
  type ReconcileTxn,
  YNAB_FULL_HISTORY_SINCE,
} from '@sync/reconcile-commit';
import type { DecisionLookup } from '@sync/sync-decisions';
import { loadDecisionLookup } from '@sync/sync-decisions-io';
import { mapYnabTransactions } from '@sync/ynab-map';
import { logEvent } from '@sync/log-file';
import { ApiError } from './api-errors';
import { loadSyncAccounts } from './accounts-config';
import { getBudgetId } from './budget-id';
import { getProjectRoot } from './project-root';
import { runningJobKind as defaultRunningJobKind } from './sync-jobs';
import type { JobKind } from './sync-runner';
import { accountHasWaitingRows } from './waiting-rows';
import { sharedWriteLock } from './write-lock';
import { getYnabClient } from './ynab';

export interface ReconcileServiceDeps {
  client: Pick<YnabClient, 'getAccounts' | 'getTransactions' | 'updateTransactions'>;
  budgetId: string;
  projectRoot: string;
  isConfiguredAccount: (ynabAccountId: string) => Promise<boolean>;
  runningJobKind: () => JobKind | null;
  /** Throws its own 409 (`sessionUnreadable`) when it cannot tell. */
  hasWaitingRows: (ynabAccountId: string) => Promise<boolean>;
  /** The ledger as it is now: a check is compared again under it. */
  loadDecisions: () => Promise<DecisionLookup>;
  now: () => number;
}

/**
 * Why a request is refused (a 409 carries it as `reason`). `accountHasWaitingRows` adds one of its
 * own, `sessionUnreadable`, whose text names the file.
 */
type Refusal =
  | 'jobRunning'
  | 'waitingSession'
  | 'noCheck'
  | 'checkChanged'
  | 'stale'
  | 'billRowsChanged'
  | 'paymentNotCleared'
  | 'noBalance'
  | 'expectedMismatch'
  | 'balanceMismatch'
  | 'sumMismatch'
  | 'notInCheck'
  | 'notInExpectedState'
  | 'empty'
  | 'tooMany';

const MISMATCH_TEXT =
  "YNAB's cleared balance no longer equals the provider's balance. Check the balance again.";
const ROWS_SUM_TEXT =
  "YNAB's rows for this account do not add up to its cleared balance, so nothing was reconciled. Open the account in YNAB and check its transactions.";
const BILL_SUM_TEXT = 'The rows up to this bill no longer add up to it. Reload the page.';
const OTHER_BILL_TEXT = 'The bill on screen is not the one compared now. Reload the page.';
const ROW_CHANGED_TEXT = 'This row was already changed or is no longer listed. Reload the page.';

/** The fixed text of every refusal; none carries a value. */
const REFUSAL_TEXT: Record<Refusal, string> = {
  jobRunning: 'A sync or balance check is running. Wait for it to finish.',
  waitingSession:
    "Finish reviewing this account's waiting sync first: the balance cannot match while its rows are not in YNAB.",
  noCheck: "Check this account's balance first.",
  checkChanged: 'This account was checked again. Reload the page.',
  stale: 'The check is over a day old. Check the balance again.',
  billRowsChanged:
    'The rows this bill covers changed in YNAB. Reload the page, or check the balance again.',
  paymentNotCleared: "Mark the card's payment cleared first, on this page.",
  noBalance: 'The provider gave no balance, so this account cannot be reconciled.',
  expectedMismatch: 'The balance on screen is not the checked one. Reload the page.',
  balanceMismatch: MISMATCH_TEXT,
  sumMismatch: ROWS_SUM_TEXT,
  notInCheck: ROW_CHANGED_TEXT,
  notInExpectedState: ROW_CHANGED_TEXT,
  empty: ROW_CHANGED_TEXT,
  tooMany: ROW_CHANGED_TEXT,
};

const YNAB_REFUSED_TEXT =
  'YNAB refused the change. Open YNAB to see why; rows already changed stay so.';
const YNAB_UNCONFIRMED_TEXT =
  'YNAB did not confirm every row. Run it again: rows already changed stay so.';
const YNAB_NO_ANSWER_TEXT =
  'YNAB did not answer. Open YNAB to see which rows changed, then run it again.';

const refuse = (reason: Refusal, text: string = REFUSAL_TEXT[reason]): ApiError =>
  new ApiError(409, text, { reason });
const unknownAccount = (): ApiError => new ApiError(404, 'Unknown account');

/** The defaults are built only for a dependency the caller did not pass. */
function resolveDeps(partial: Partial<ReconcileServiceDeps>): ReconcileServiceDeps {
  const projectRoot = partial.projectRoot ?? getProjectRoot();
  return {
    client: partial.client ?? getYnabClient(),
    budgetId: partial.budgetId ?? getBudgetId(),
    projectRoot,
    isConfiguredAccount:
      partial.isConfiguredAccount ??
      (async (id) => {
        const loaded = await loadSyncAccounts();
        return loaded.ok && loaded.mappings.some((m) => m.ynabAccountId === id);
      }),
    runningJobKind: partial.runningJobKind ?? defaultRunningJobKind,
    hasWaitingRows: partial.hasWaitingRows ?? accountHasWaitingRows,
    loadDecisions:
      partial.loadDecisions ?? (() => loadDecisionLookup(path.join(projectRoot, 'data'))),
    now: partial.now ?? Date.now,
  };
}

/** Every transaction of the account, never YNAB's default last year: the gate sums them all. */
const readAccountHistory = (d: ReconcileServiceDeps, ynabAccountId: string) =>
  d.client.getTransactions(d.budgetId, {
    accountId: ynabAccountId,
    sinceDate: YNAB_FULL_HISTORY_SINCE,
  });

const toTxn = (t: Transaction): ReconcileTxn => ({
  id: t.id,
  cleared: t.cleared,
  amount: t.amount,
  deleted: t.deleted,
});

/** The refusals every request meets first, in the table's order; the stored check on success. */
async function requireFreshCheck(
  d: ReconcileServiceDeps,
  ynabAccountId: string,
  checkedAt: string,
  opts: { waitingSession: boolean }
) {
  if (d.runningJobKind() !== null) throw refuse('jobRunning');
  if (opts.waitingSession && (await d.hasWaitingRows(ynabAccountId))) {
    throw refuse('waitingSession');
  }
  const check = await readReconcileCheck(path.join(d.projectRoot, ...CHECKS_DIR), ynabAccountId);
  if (check === null) throw refuse('noCheck');
  if (checkedAt !== check.checkedAt) throw refuse('checkChanged');
  if (!isCheckFresh(check.checkedAt, d.now())) throw refuse('stale');
  return check;
}

/**
 * A fresh check compared again with `live`, the account's whole history the caller has just read
 * and goes on to judge. A card's check stored with its rows but without its bills has only its row
 * lists matched again: its bill fields and its balance stay as stored. One stored without its rows
 * stays as it was.
 */
const compareAgain = async (
  d: ReconcileServiceDeps,
  check: ReconcileCheck,
  live: Transaction[]
): Promise<ReconcileCheck> =>
  rematchCheck(check, mapYnabTransactions(live), await d.loadDecisions());

/** The balance the check asks YNAB for, when there is one. */
function checkedBalance(check: ReconcileCheck): number {
  if (check.providerBalanceMilli === null) throw refuse('noBalance');
  return check.providerBalanceMilli;
}

/** Refuses when the balance the page showed is not the one the check asks for now. */
function requireShownBalance(balanceMilli: number, expectedClearedBalance: number): void {
  if (expectedClearedBalance !== balanceMilli) throw refuse('expectedMismatch');
}

/** Every sent id appears in the answer with the target value: the only proof a PATCH landed. */
function answerConfirms(
  answer: { transactions?: Transaction[] | undefined },
  patches: readonly ClearedPatch[]
): boolean {
  const byId = new Map((answer.transactions ?? []).map((t) => [t.id, t.cleared]));
  return patches.every((p) => byId.get(p.id) === p.cleared);
}

interface WriteContext {
  d: ReconcileServiceDeps;
  ynabAccountId: string;
  kind: 'commit' | 'cleared';
}

/**
 * Sends `ids` as `{ id, cleared: target }` patches, one request per chunk, and returns when every
 * id is verified. A chunk whose answer is not verified, or that threw, STOPS the loop: nothing
 * later is sent, and the account is read back. The read-back is a success only when every id (all
 * chunks) is in the target state; otherwise it throws a 502 with the counts over all `ids`. Only
 * a read-back can turn an unknown outcome into a success.
 */
async function sendVerified(
  ctx: WriteContext,
  ids: readonly string[],
  target: ClearedStatus,
  chunkSize: number
): Promise<void> {
  const { d, ynabAccountId, kind } = ctx;
  const rows = ids.length;
  logEvent('reconcile.started', {
    msg: `[reconcile] marking ${rows} row(s) ${target}`,
    attrs: { change: target, rows, ...(kind === 'cleared' ? { ids } : {}) },
    accountId: ynabAccountId,
  });
  const completed = () =>
    logEvent('reconcile.completed', {
      msg: `[reconcile] ${rows} row(s) are ${target}`,
      attrs: { change: target, rows },
      accountId: ynabAccountId,
    });
  for (const part of chunk(ids, chunkSize)) {
    const patches: ClearedPatch[] = part.map((id) => ({ id, cleared: target }));
    let failure: unknown;
    try {
      const answer = await d.client.updateTransactions(d.budgetId, patches);
      if (answerConfirms(answer, patches)) continue;
      failure = new Error('YNAB answered without every row in its target state');
    } catch (error) {
      failure = error;
    }

    logEvent('reconcile.unverified', {
      msg: `[reconcile] rows not confirmed ${target}; reading the account back`,
      code: 'RECONCILE_UNVERIFIED',
      error: failure,
      attrs: { change: target },
      accountId: ynabAccountId,
    });
    let live: Transaction[];
    try {
      live = (await readAccountHistory(d, ynabAccountId)).transactions;
    } catch (error) {
      throw new ApiError(502, YNAB_NO_ANSWER_TEXT, {}, { cause: error });
    }
    const inTarget = new Set(
      live.filter((t) => !t.deleted && t.cleared === target).map((t) => t.id)
    );
    const done = ids.filter((id) => inTarget.has(id)).length;
    // Success only when EVERY id is in the target state; nothing later is ever sent.
    if (done === ids.length) return completed();
    throw new ApiError(
      502,
      isYnabRefusal(failure) ? YNAB_REFUSED_TEXT : YNAB_UNCONFIRMED_TEXT,
      {
        [kind === 'commit' ? 'reconciled' : 'changed']: done,
        remaining: ids.length - done,
      },
      { cause: failure }
    );
  }
  completed();
}

/**
 * Marks rows `reconciled`, when the stored check is fresh and its gate holds now. A bank or Max
 * check locks every `cleared` row of the account through the exact four-way gate (DECISIONS #157),
 * and its balance is refused before YNAB is read.
 *
 * A card's check is compared again with YNAB's rows as read here, and everything after that uses
 * the result: the bill and the balance the page must have shown, the rows to lock, the bill gate
 * and the record's bill. `expectedBillingDate` is the bill the page named: two bills in a row can
 * be equal, so the balance alone would let an old page lock the next bill's rows. `expectedRows`
 * is how many rows the page said would lock (the bill's rows and its payments to clear); more than
 * that is refused. A card's request that names no bill, or no count, confirms none. Fewer rows
 * are accepted, so a second click, or a retry after a run that stopped part-way, works.
 *
 * Every refusal is a 409 with a `reason`, checked in the documented order and before any YNAB
 * write. On success it writes the reconcile record, even when no row needed changing.
 */
export async function commitReconcile(
  ynabAccountId: string,
  body: {
    expectedClearedBalance: number;
    checkedAt: string;
    expectedRows?: number;
    expectedBillingDate?: string;
  },
  deps: Partial<ReconcileServiceDeps> = {}
): Promise<{ reconciled: number; reconciledAt: string; clearedBalance: number }> {
  const d = resolveDeps(deps);
  if (!isSafeAccountId(ynabAccountId) || !(await d.isConfiguredAccount(ynabAccountId))) {
    throw unknownAccount();
  }
  return sharedWriteLock(`reconcile:${ynabAccountId}`)(async () => {
    const check = await requireFreshCheck(d, ynabAccountId, body.checkedAt, {
      waitingSession: true,
    });

    // A bill check commits through the bill gate (decision 0163): the account's cleared balance
    // is not part of it, the rows up to the bill and their sum are.
    let ids: string[];
    let balanceMilli: number;
    let billingDate: string | undefined;
    if (check.basis === 'bill') {
      const live = (await readAccountHistory(d, ynabAccountId)).transactions;
      const current = await compareAgain(d, check, live);
      balanceMilli = checkedBalance(current);
      // The bill before its balance: another bill mostly has another balance too, and the refusal
      // names what changed.
      billingDate = current.bill?.billingDate;
      if (billingDate === undefined || billingDate !== body.expectedBillingDate) {
        throw refuse('expectedMismatch', OTHER_BILL_TEXT);
      }
      requireShownBalance(balanceMilli, body.expectedClearedBalance);
      const rows = current.reconcileIds.length + current.paymentsToClear.length;
      if (rows > (body.expectedRows ?? 0)) throw refuse('billRowsChanged');
      const plan = planBillReconcile({ transactions: live.map(toTxn), check: current });
      if (plan.kind === 'refused') {
        // The bill's own sum has its own text: the account's cleared balance is not part of it.
        throw refuse(plan.reason, plan.reason === 'sumMismatch' ? BILL_SUM_TEXT : undefined);
      }
      ids = plan.ids;
    } else {
      balanceMilli = checkedBalance(check);
      requireShownBalance(balanceMilli, body.expectedClearedBalance);
      const account = (await d.client.getAccounts(d.budgetId)).accounts.find(
        (a) => a.id === ynabAccountId
      );
      if (account === undefined) throw unknownAccount();
      const live = (await readAccountHistory(d, ynabAccountId)).transactions;
      const plan = planReconcile({
        transactions: live.map(toTxn),
        accountClearedMilli: account.cleared_balance,
        expectedMilli: balanceMilli,
      });
      if (plan.kind === 'refused') throw refuse(plan.reason);
      ids = plan.ids;
    }

    await sendVerified(
      { d, ynabAccountId, kind: 'commit' },
      ids,
      'reconciled',
      RECONCILE_PATCH_CHUNK
    );

    const reconciledAt = new Date(d.now()).toISOString();
    await writeReconcileRecord(
      {
        schemaVersion: 1,
        ynabAccountId,
        reconciledAt,
        clearedBalanceMilli: balanceMilli,
        ...(billingDate === undefined ? {} : { billingDate }),
      },
      path.join(d.projectRoot, ...RECONCILED_DIR)
    );
    return {
      reconciled: ids.length,
      reconciledAt,
      clearedBalance: balanceMilli,
    };
  });
}

/**
 * Marks listed rows `uncleared` (rows the check found cleared in YNAB but not at the source) or
 * `cleared` (rows done at the source but uncleared in YNAB, or a card payment its bill waits for),
 * so the balance can match. The stored check is compared again with YNAB's rows as read here,
 * whatever its basis: only ids it lists now, and that are in the expected state now, are accepted;
 * a `reconciled` row never is. One PATCH of `{ id, cleared }` only.
 */
export async function changeCleared(
  ynabAccountId: string,
  body: { transactionIds: string[]; cleared: 'uncleared' | 'cleared'; checkedAt: string },
  deps: Partial<ReconcileServiceDeps> = {}
): Promise<{ changed: number }> {
  const d = resolveDeps(deps);
  if (!isSafeAccountId(ynabAccountId) || !(await d.isConfiguredAccount(ynabAccountId))) {
    throw unknownAccount();
  }
  return sharedWriteLock(`reconcile:${ynabAccountId}`)(async () => {
    const check = await requireFreshCheck(d, ynabAccountId, body.checkedAt, {
      waitingSession: false,
    });
    const sizeRefusal = clearedIdsRefusal(body.transactionIds);
    if (sizeRefusal) throw refuse(sizeRefusal);
    const live = (await readAccountHistory(d, ynabAccountId)).transactions;
    const plan = planClearedChange({
      check: await compareAgain(d, check, live),
      ids: body.transactionIds,
      target: body.cleared,
      live: live.map(toTxn),
    });
    if (plan.kind === 'refused') throw refuse(plan.reason);

    // At most MAX_CLEARED_IDS ids: one PATCH.
    await sendVerified(
      { d, ynabAccountId, kind: 'cleared' },
      plan.ids,
      body.cleared,
      plan.ids.length
    );
    return { changed: plan.ids.length };
  });
}
