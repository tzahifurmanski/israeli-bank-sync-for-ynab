/**
 * The server-side assembly behind `GET /api/reconcile`: each configured account's stored check
 * (`data/reconcile/checks`) and reconcile record (`data/reconcile/reconciled`) against YNAB's
 * cleared balance read now, as one state per account. A fresh check is compared again with the
 * account's YNAB rows read now (`rematchCheck`), so a row imported after the check is no longer
 * listed: a bank or Max check when its lists name rows or the account's cleared balance has moved
 * since, a card's check always, its bill, the rows up to it and its balance included, from the
 * account's whole history (`currentLists` has the reason). Read-only: it reads two files per
 * account, the ledger when a check is compared again, one YNAB call, and one more per account
 * compared again; it writes nothing.
 */
import path from 'path';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  readReconcileCheck,
  readReconcileRecord,
} from '@sync/reconcile-check-io';
import {
  isCheckFresh,
  reconcileState,
  rematchCheck,
  type CheckedBill,
  type ReconcileCheck,
  type ReconcileRecord,
  type ReconcileState,
} from '@sync/reconcile-check';
import { YNAB_FULL_HISTORY_SINCE } from '@sync/reconcile-commit';
import { BALANCE_BASIS } from '@sync/provider-balance';
import { isSyncProvider } from '@sync/sync-providers';
import type { BillCandidate } from '@sync/reconcile-bill';
import { addDaysYmd } from '@sync/calendar';
import { HISTORY_LOOKBACK_DAYS } from '@sync/match-criteria';
import type { DecisionLookup } from '@sync/sync-decisions';
import { loadDecisionLookup } from '@sync/sync-decisions-io';
import { mapYnabTransactions } from '@sync/ynab-map';
import { logEvent } from '@sync/log-file';
import type { YnabTransaction } from '@sync/types';
import { ApiError } from './api-errors';
import {
  loadSyncAccounts,
  type SyncAccountMapping,
  type SyncAccountsResult,
} from './accounts-config';
import { getBudgetId } from './budget-id';
import { getProjectRoot } from './project-root';
import { getYnabClient } from './ynab';

/**
 * A stored check as the page gets it: without the bank rows it keeps (`source`) and without the
 * ids of a bill's rows (`reconcileIds`, `laterBillReconciledIds`). Those stay on the server, where
 * the commit works them out again; the view carries the counts the page shows instead, and a
 * card's Reconcile sends back the count of rows it would lock.
 */
export type ReconcileCheckView = Omit<
  ReconcileCheck,
  'source' | 'reconcileIds' | 'laterBillReconciledIds'
>;

export interface ReconcileAccountView {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  state: ReconcileState;
  differenceMilli: number | null;
  /** YNAB's cleared balance for the account, read now. */
  liveClearedMilli: number;
  lastReconciledAt: string | null;
  /** When the app's own reconcile last ran (its record's time), or null when it never did. */
  reconciledAt: string | null;
  /**
   * The stored check for the account's page, compared again with YNAB now where that applies
   * (`currentLists`), without the bank rows and row ids it keeps (`ReconcileCheckView`). The MCP
   * tool trims it further.
   */
  check: ReconcileCheckView | null;
  /**
   * A bill account: the Israel date of the bill the state is about, the check's bill, or the
   * record's for a reconciled account. Null for any other account, or when no bill was compared.
   */
  billingDate: string | null;
  /** The check's bill (decision 0163); null for another basis or when no bill could be compared. */
  bill: CheckedBill | null;
  /** Every bill the check could compare, newest first; empty for another basis. */
  billCandidates: BillCandidate[];
  /** `cleared` rows on a bill after the checked one; they stay cleared. */
  laterBillCleared: number;
  /** `reconciled` rows the strong tiers place on a bill after the checked one; left out of it. */
  laterBillReconciled: number;
  /** How many bill rows a reconcile would lock (`reconcileIds`); the ids never leave the server. */
  reconcileCount: number;
  /** Uncleared transfers that would be a payment of a bill. */
  paymentsNotCleared: number;
}

/** The slice of a YNAB account this view reads. */
export interface ReconcileYnabAccount {
  id: string;
  cleared_balance: number;
  last_reconciled_at?: string | null;
}

export interface ReconcileViewDeps {
  loadAccounts: () => Promise<SyncAccountsResult>;
  getYnabAccounts: () => Promise<ReconcileYnabAccount[]>;
  readCheck: (ynabAccountId: string) => Promise<ReconcileCheck | null>;
  readRecord: (ynabAccountId: string) => Promise<ReconcileRecord | null>;
  /** One account's YNAB rows dated `sinceDate` or later, read now. */
  getAccountRows: (ynabAccountId: string, sinceDate: string) => Promise<YnabTransaction[]>;
  loadDecisions: () => Promise<DecisionLookup>;
  now: () => number;
}

function defaultDeps(): ReconcileViewDeps {
  return {
    loadAccounts: loadSyncAccounts,
    getYnabAccounts: async () => (await getYnabClient().getAccounts(getBudgetId())).accounts,
    readCheck: (id) => readReconcileCheck(path.join(getProjectRoot(), ...CHECKS_DIR), id),
    readRecord: (id) => readReconcileRecord(path.join(getProjectRoot(), ...RECONCILED_DIR), id),
    getAccountRows: async (id, sinceDate) =>
      mapYnabTransactions(
        (await getYnabClient().getTransactions(getBudgetId(), { accountId: id, sinceDate }))
          .transactions
      ),
    loadDecisions: () => loadDecisionLookup(path.join(getProjectRoot(), 'data')),
    now: () => Date.now(),
  };
}

/**
 * One view per configured account that YNAB still lists (a deleted or unknown account has no
 * balance to compare), in the configuration's order. The accounts are built at once: a card's read
 * of its whole history must not hold up the others. A broken accounts file is a 409 carrying its
 * own message, which names the file and the fix and never a value. With `only`, the view is that
 * account's alone and no other account's check, record or rows are read.
 */
export async function buildReconcileView(
  overrides: Partial<ReconcileViewDeps> = {},
  only?: { accountId: string }
): Promise<ReconcileAccountView[]> {
  const deps = { ...defaultDeps(), ...overrides };
  const loaded = await deps.loadAccounts();
  if (!loaded.ok) throw new ApiError(409, loaded.message);
  const ynabAccounts = new Map((await deps.getYnabAccounts()).map((a) => [a.id, a]));
  const now = deps.now();
  let decisions: Promise<DecisionLookup> | undefined;
  const ledger = (): Promise<DecisionLookup> => (decisions ??= deps.loadDecisions());

  const viewOf = async (mapping: SyncAccountMapping): Promise<ReconcileAccountView | null> => {
    const ynab = ynabAccounts.get(mapping.ynabAccountId);
    if (!ynab) return null;
    const stored = await deps.readCheck(mapping.ynabAccountId);
    const { check: current, comparedAgain } =
      stored === null
        ? { check: null, comparedAgain: false }
        : await currentLists(stored, ynab.cleared_balance, now, deps, ledger);
    const check = current === null ? null : forPage(current);
    const record = await deps.readRecord(mapping.ynabAccountId);
    // A bill-basis account with no check is reconciled only by a record that names its bill; its
    // balance is never compared with the old rule (decision 0163).
    const billBasis =
      isSyncProvider(mapping.provider) && BALANCE_BASIS[mapping.provider] === 'bill';
    const comparable =
      check === null && billBasis && record?.billingDate === undefined ? null : record;
    const { state, differenceMilli } = reconcileState({
      check: current,
      record: comparable,
      liveClearedMilli: ynab.cleared_balance,
      now,
      comparedAgain,
    });
    return {
      ynabAccountId: mapping.ynabAccountId,
      ynabAccountName: mapping.ynabAccountName,
      provider: mapping.provider,
      state,
      differenceMilli,
      liveClearedMilli: ynab.cleared_balance,
      lastReconciledAt: ynab.last_reconciled_at ?? null,
      reconciledAt: record?.reconciledAt ?? null,
      check,
      billingDate:
        state === 'reconciled'
          ? (comparable?.billingDate ?? null)
          : (check?.bill?.billingDate ?? null),
      bill: check?.bill ?? null,
      billCandidates: check?.billCandidates ?? [],
      laterBillCleared: check?.laterBillCleared ?? 0,
      laterBillReconciled: current?.laterBillReconciledIds.length ?? 0,
      reconcileCount: current?.reconcileIds.length ?? 0,
      paymentsNotCleared: check?.paymentsNotCleared ?? 0,
    };
  };
  const mappings =
    only === undefined
      ? loaded.mappings
      : loaded.mappings.filter((m) => m.ynabAccountId === only.accountId);
  const views = await Promise.all(mappings.map(viewOf));
  return views.filter((view) => view !== null);
}

/**
 * The check compared again with YNAB now, while it is fresh (a stale one cannot be reconciled)
 * and kept its rows. When YNAB cannot be read, the check stands as stored.
 *
 * A bank or Max check is compared again only when its lists name rows or the account's cleared
 * balance has moved since: its state depends on that balance alone. A card's check always is,
 * because its bill also counts what moves neither: a card payment created from the bank account
 * arrives `uncleared`, and the page must then show it as a payment to clear; and a reconciled row
 * set back to `cleared` is one more row to lock. It is compared with the account's whole history,
 * because the bill counts rows from long before the check's window. A card's check stored without
 * its bills could only have its lists matched again, not its bill, so it stands as stored.
 *
 * `comparedAgain` is true only when `rematchCheck` ran: a card's newer reconcile record is held
 * against the check then, and stands on its own over one shown as stored (`reconcileState`).
 */
async function currentLists(
  check: ReconcileCheck,
  liveClearedMilli: number,
  now: number,
  deps: ReconcileViewDeps,
  ledger: () => Promise<DecisionLookup>
): Promise<{ check: ReconcileCheck; comparedAgain: boolean }> {
  const asStored = { check, comparedAgain: false };
  if (check.source === undefined || !isCheckFresh(check.checkedAt, now)) return asStored;
  const byBill = check.basis === 'bill';
  if (byBill) {
    if (check.source.bills === undefined) return asStored;
  } else {
    const listsRows =
      check.atSourceNotInYnab.length > 0 ||
      check.clearedInYnabNotAtSource.length > 0 ||
      check.pendingAtSource.length > 0 ||
      check.completedAtSourceUnclearedInYnab.length > 0;
    if (!listsRows && liveClearedMilli === check.ynabClearedAtCheck) return asStored;
  }
  try {
    const rows = await deps.getAccountRows(
      check.ynabAccountId,
      byBill ? YNAB_FULL_HISTORY_SINCE : addDaysYmd(check.window.start, -HISTORY_LOOKBACK_DAYS)
    );
    return { check: rematchCheck(check, rows, await ledger()), comparedAgain: true };
  } catch (error) {
    logEvent('reconcile.lists_kept', {
      msg: '[reconcile] check not compared again; it is shown as stored',
      code: 'RECONCILE_LISTS_KEPT',
      error,
      accountId: check.ynabAccountId,
    });
    return asStored;
  }
}

/** The check without the bank rows and the row ids it keeps: they never leave the server. */
function forPage(check: ReconcileCheck): ReconcileCheckView {
  const {
    source: _source,
    reconcileIds: _reconcileIds,
    laterBillReconciledIds: _laterBillReconciledIds,
    ...rest
  } = check;
  return rest;
}
