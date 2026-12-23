/**
 * The server-side assembly behind `GET /api/reconcile`: each configured account's stored check
 * (`data/reconcile/checks`) and reconcile record (`data/reconcile/reconciled`) against YNAB's
 * cleared balance read now, as one state per account. A fresh check is compared again with the
 * account's YNAB rows read now (`rematchCheck`), so a row imported after the check is no longer
 * listed: a bank or Max check when its lists name rows or the account's cleared balance has moved
 * since, a card's check always, its bill, the rows up to it and its balance included, from the
 * account's whole history (`currentLists` has the reason). A check a sync saved was compared with
 * nothing yet, so it always is here; when it cannot be, the account reads as not compared, never
 * as a match, a difference or a missing balance. An account whose last sync still has rows to
 * review is `waitingReview` and none of its rows are read. Read-only: it reads two files per
 * account, the review sessions once, the ledger when a check is compared again, one YNAB call,
 * and one more per account compared again; it writes nothing.
 */
import path from 'path';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  billCheckStart,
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
import { addDaysYmd, israelYmd } from '@sync/calendar';
import { HISTORY_LOOKBACK_DAYS } from '@sync/match-criteria';
import { latestSession } from '@sync/waiting-session';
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
import { listSessions } from './session-store';
import { hasWaitingRows } from './waiting-rows';
import { getYnabClient } from './ynab';

/**
 * A stored check as the page gets it: without the bank rows it keeps (`source`), the ids of a
 * bill's rows (`reconcileIds`, `laterBillReconciledIds`) and the id of its sync's session
 * (`sessionId`). Those stay on the server, where the commit works the rows out again; the view
 * carries the counts the page shows instead (and `laterSync` for the session), and a card's
 * Reconcile sends back the count of rows it would lock.
 */
export type ReconcileCheckView = Omit<
  ReconcileCheck,
  'source' | 'reconcileIds' | 'laterBillReconciledIds' | 'sessionId'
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
  /**
   * Set when a sync saved the account's balance and YNAB could not be read to compare it: `check`
   * is then null and the state `notChecked`, but no bank sign-in is needed, only another read.
   */
  notCompared?: boolean;
  /**
   * Set when `check` is a sync's and was not compared with YNAB for this view (it is stale, review
   * rows wait, or YNAB could not be read): its lists and bill are empty and say nothing.
   */
  listsNotCompared?: boolean;
  /**
   * Set when comparing the check with YNAB again was tried for this view and failed, whoever saved
   * it: another read is what is missing. Never set for a check that was not tried (it is stale, or
   * review rows wait).
   */
  readFailed?: boolean;
  /**
   * Set when `check` is a sync's and a later sync wrote the account's newest session but saved no
   * check: the balance is from before that sync's rows.
   */
  laterSync?: boolean;
  /**
   * Set when a card's check, saved by a sync, starts later than a check job's would
   * (`billCheckStart`): it may miss a row or a payment of the bill before.
   */
  shortWindow?: boolean;
  /**
   * Set, whatever the state, while the account's last sync has rows a person has not imported or
   * ignored: the server refuses a check of it, so no screen offers one.
   */
  waitingRows?: boolean;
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
  /**
   * The review sessions, read once per view: which accounts still have rows to review, and whether
   * a sync ran after the one that saved an account's check.
   */
  listSessions: () => Promise<
    readonly (Parameters<typeof hasWaitingRows>[0][number] & { id: string })[]
  >;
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
    listSessions,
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
  const mappings =
    only === undefined
      ? loaded.mappings
      : loaded.mappings.filter((m) => m.ynabAccountId === only.accountId);
  // The order matters while a sync or an import runs. A sync writes its session before its check,
  // so with the checks read first, none is judged without its session. YNAB's balances come last:
  // rows imported in between then read as still waiting, never as a gap.
  const checks = new Map(
    await Promise.all(
      mappings.map(async (m) => [m.ynabAccountId, await deps.readCheck(m.ynabAccountId)] as const)
    )
  );
  const sessions = await deps.listSessions();
  const ynabAccounts = new Map((await deps.getYnabAccounts()).map((a) => [a.id, a]));
  const now = deps.now();
  let decisions: Promise<DecisionLookup> | undefined;
  const ledger = (): Promise<DecisionLookup> => (decisions ??= deps.loadDecisions());

  const viewOf = async (mapping: SyncAccountMapping): Promise<ReconcileAccountView | null> => {
    const ynab = ynabAccounts.get(mapping.ynabAccountId);
    if (!ynab) return null;
    const stored = checks.get(mapping.ynabAccountId) ?? null;
    const waitingRows = hasWaitingRows(sessions, mapping.ynabAccountId);
    const {
      check: read,
      comparedAgain,
      readFailed,
    } = stored === null || waitingRows
      ? { check: stored, comparedAgain: false, readFailed: false }
      : await currentLists(stored, ynab.cleared_balance, now, deps, ledger);
    const record = await deps.readRecord(mapping.ynabAccountId);
    // A bill-basis account with no check is reconciled only by a record that names its bill; its
    // balance is never compared with the old rule (decision 0163).
    const billBasis =
      isSyncProvider(mapping.provider) && BALANCE_BASIS[mapping.provider] === 'bill';
    const comparable =
      read === null && billBasis && record?.billingDate === undefined ? null : record;
    const judged = reconcileState({
      check: read,
      record: comparable,
      liveClearedMilli: ynab.cleared_balance,
      now,
      comparedAgain,
      waitingRows,
    });
    const uncompared = read?.savedBy === 'sync' && !comparedAgain;
    const notCompared =
      uncompared &&
      !waitingRows &&
      isCheckFresh(read.checkedAt, now) &&
      !reconciledWithoutRows(judged.state, read, ynab.cleared_balance);
    const current = notCompared ? null : read;
    const check = current === null ? null : forPage(current);
    const { state, differenceMilli } = notCompared
      ? { state: 'notChecked' as const, differenceMilli: null }
      : judged;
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
      ...(notCompared ? { notCompared } : {}),
      ...(uncompared && !notCompared ? { listsNotCompared: true } : {}),
      ...(readFailed ? { readFailed } : {}),
      ...(current !== null && hasLaterSync(current, sessions) ? { laterSync: true } : {}),
      ...(comparedAgain && read !== null && hasShortWindow(read) ? { shortWindow: true } : {}),
      ...(waitingRows ? { waitingRows } : {}),
    };
  };
  const views = await Promise.all(mappings.map(viewOf));
  return views.filter((view) => view !== null);
}

/**
 * Whether an account reads `reconciled` on grounds that need no row, so a fresh sync-saved check
 * that could not be compared leaves it so: a card by a record newer than the check
 * (`reconcileState`), a bank or Max account only while the check's own balance equals YNAB's too.
 */
function reconciledWithoutRows(
  state: ReconcileState,
  check: ReconcileCheck,
  liveClearedMilli: number
): boolean {
  return (
    state === 'reconciled' &&
    (check.basis === 'bill' || check.providerBalanceMilli === liveClearedMilli)
  );
}

/**
 * Whether the account's newest session is not the one the check's own sync wrote, and is newer than
 * the check: a later sync saved no check. A check that names no session (a check job's, or a file
 * stored before the id was kept) tells nothing, and a later session whose file is gone is not seen.
 */
function hasLaterSync(
  check: ReconcileCheck,
  sessions: Awaited<ReturnType<ReconcileViewDeps['listSessions']>>
): boolean {
  if (check.sessionId === undefined) return false;
  const newest = latestSession(sessions, { id: check.ynabAccountId });
  return (
    newest !== null &&
    newest.id !== check.sessionId &&
    Date.parse(newest.createdAt) > Date.parse(check.checkedAt)
  );
}

/** Whether a sync's card check starts after the day a check job would have fetched from. */
function hasShortWindow(check: ReconcileCheck): boolean {
  return (
    check.savedBy === 'sync' &&
    check.basis === 'bill' &&
    check.window.start > billCheckStart(israelYmd(Date.parse(check.checkedAt)))
  );
}

/**
 * The check compared again with YNAB now, while it is fresh (a stale one cannot be reconciled)
 * and kept its rows. When YNAB cannot be read, the check stands as stored; one a sync saved has
 * nothing stored to show, and the caller tells it by `comparedAgain`.
 *
 * A bank or Max check is compared again only when its lists name rows or the account's cleared
 * balance has moved since: its state depends on that balance alone. One a sync saved always is,
 * because its empty lists were never compared. A card's check always is,
 * because its bill also counts what moves neither: a card payment created from the bank account
 * arrives `uncleared`, and the page must then show it as a payment to clear; and a reconciled row
 * set back to `cleared` is one more row to lock. It is compared with the account's whole history,
 * because the bill counts rows from long before the check's window. A card's check stored without
 * its bills could only have its lists matched again, not its bill, so it stands as stored.
 *
 * `comparedAgain` is true only when `rematchCheck` ran: a card's newer reconcile record is held
 * against the check then, and stands on its own over one shown as stored (`reconcileState`).
 * `readFailed` is true only when comparing was tried and could not be done.
 */
async function currentLists(
  check: ReconcileCheck,
  liveClearedMilli: number,
  now: number,
  deps: ReconcileViewDeps,
  ledger: () => Promise<DecisionLookup>
): Promise<{ check: ReconcileCheck; comparedAgain: boolean; readFailed: boolean }> {
  const asStored = { check, comparedAgain: false, readFailed: false };
  if (check.source === undefined || !isCheckFresh(check.checkedAt, now)) return asStored;
  const byBill = check.basis === 'bill';
  if (byBill) {
    if (check.source.bills === undefined) return asStored;
  } else if (check.savedBy !== 'sync') {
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
    return {
      check: rematchCheck(check, rows, await ledger()),
      comparedAgain: true,
      readFailed: false,
    };
  } catch (error) {
    logEvent('reconcile.lists_kept', {
      msg:
        check.savedBy === 'sync'
          ? '[reconcile] the balance a sync saved was not compared with YNAB'
          : '[reconcile] check not compared again; it is shown as stored',
      code: 'RECONCILE_LISTS_KEPT',
      error,
      accountId: check.ynabAccountId,
    });
    return { ...asStored, readFailed: true };
  }
}

/** The check without the bank rows and the ids it keeps: they never leave the server. */
function forPage(check: ReconcileCheck): ReconcileCheckView {
  const {
    source: _source,
    reconcileIds: _reconcileIds,
    laterBillReconciledIds: _laterBillReconciledIds,
    sessionId: _sessionId,
    ...rest
  } = check;
  return rest;
}
