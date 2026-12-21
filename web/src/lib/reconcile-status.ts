/**
 * The server-side assembly behind `GET /api/reconcile`: each configured account's stored check
 * (`data/reconcile/checks`) and reconcile record (`data/reconcile/reconciled`) against YNAB's
 * cleared balance read now, as one state per account. A fresh check whose lists name rows, or
 * whose account's cleared balance has moved since, has its lists matched again against the
 * account's YNAB rows read now (`rematchCheck`), so a row imported after the check is no longer
 * listed. Read-only: it reads two files per account, the ledger when a check is matched again,
 * one YNAB call, and one more per account matched again; it writes nothing.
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
  type ReconcileCheck,
  type ReconcileRecord,
  type ReconcileState,
} from '@sync/reconcile-check';
import { addDaysYmd } from '@sync/calendar';
import { HISTORY_LOOKBACK_DAYS } from '@sync/match-criteria';
import type { DecisionLookup } from '@sync/sync-decisions';
import { loadDecisionLookup } from '@sync/sync-decisions-io';
import { mapYnabTransactions } from '@sync/ynab-map';
import { logServer } from '@sync/log-file';
import type { YnabTransaction } from '@sync/types';
import { ApiError } from './api-errors';
import { loadSyncAccounts, type SyncAccountsResult } from './accounts-config';
import { getBudgetId } from './budget-id';
import { getProjectRoot } from './project-root';
import { getYnabClient } from './ynab';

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
   * The stored check for the account's page, its lists matched again against YNAB now where
   * that applies, and without the bank rows it keeps (`source`). The MCP tool trims it further.
   */
  check: ReconcileCheck | null;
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
 * balance to compare). A broken accounts file is a 409 carrying its own message, which names the
 * file and the fix and never a value.
 */
export async function buildReconcileView(
  overrides: Partial<ReconcileViewDeps> = {}
): Promise<ReconcileAccountView[]> {
  const deps = { ...defaultDeps(), ...overrides };
  const loaded = await deps.loadAccounts();
  if (!loaded.ok) throw new ApiError(409, loaded.message);
  const ynabAccounts = new Map((await deps.getYnabAccounts()).map((a) => [a.id, a]));
  const now = deps.now();
  let decisions: Promise<DecisionLookup> | undefined;
  const ledger = (): Promise<DecisionLookup> => (decisions ??= deps.loadDecisions());

  const views: ReconcileAccountView[] = [];
  for (const mapping of loaded.mappings) {
    const ynab = ynabAccounts.get(mapping.ynabAccountId);
    if (!ynab) continue;
    const stored = await deps.readCheck(mapping.ynabAccountId);
    const check =
      stored === null
        ? null
        : withoutSource(await currentLists(stored, ynab.cleared_balance, now, deps, ledger));
    const record = await deps.readRecord(mapping.ynabAccountId);
    const { state, differenceMilli } = reconcileState({
      check,
      record,
      liveClearedMilli: ynab.cleared_balance,
      now,
    });
    views.push({
      ynabAccountId: mapping.ynabAccountId,
      ynabAccountName: mapping.ynabAccountName,
      provider: mapping.provider,
      state,
      differenceMilli,
      liveClearedMilli: ynab.cleared_balance,
      lastReconciledAt: ynab.last_reconciled_at ?? null,
      reconciledAt: record?.reconciledAt ?? null,
      check,
    });
  }
  return views;
}

/**
 * The check with its lists matched again against YNAB now, when they could have changed: the
 * check keeps its rows and is fresh (a stale one cannot be reconciled), and its lists name rows
 * or the account's cleared balance has moved since. Otherwise, or when YNAB cannot be read, the
 * stored lists stand.
 */
async function currentLists(
  check: ReconcileCheck,
  liveClearedMilli: number,
  now: number,
  deps: ReconcileViewDeps,
  ledger: () => Promise<DecisionLookup>
): Promise<ReconcileCheck> {
  if (check.source === undefined || !isCheckFresh(check.checkedAt, now)) return check;
  const listsRows =
    check.atSourceNotInYnab.length > 0 ||
    check.clearedInYnabNotAtSource.length > 0 ||
    check.pendingAtSource.length > 0 ||
    check.completedAtSourceUnclearedInYnab.length > 0;
  if (!listsRows && liveClearedMilli === check.ynabClearedAtCheck) return check;
  try {
    const rows = await deps.getAccountRows(
      check.ynabAccountId,
      addDaysYmd(check.window.start, -HISTORY_LOOKBACK_DAYS)
    );
    return rematchCheck(check, rows, await ledger());
  } catch {
    logServer('warn', '[reconcile] rows not matched again; the stored lists are shown');
    return check;
  }
}

/** The check without the bank rows it keeps: they never leave the server. */
function withoutSource(check: ReconcileCheck): ReconcileCheck {
  const { source: _source, ...rest } = check;
  return rest;
}
