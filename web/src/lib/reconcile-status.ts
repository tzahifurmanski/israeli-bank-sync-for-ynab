/**
 * The server-side assembly behind `GET /api/reconcile`: each configured account's stored check
 * (`data/reconcile/checks`) and reconcile record (`data/reconcile/reconciled`) against YNAB's
 * cleared balance read now, as one state per account. Read-only: it reads two files per account
 * and one YNAB call, and writes nothing.
 */
import path from 'path';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  readReconcileCheck,
  readReconcileRecord,
} from '@sync/reconcile-check-io';
import {
  reconcileState,
  type ReconcileCheck,
  type ReconcileRecord,
  type ReconcileState,
} from '@sync/reconcile-check';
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
  /** The full stored check for the account's page; the MCP tool trims it. */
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
  now: () => number;
}

function defaultDeps(): ReconcileViewDeps {
  return {
    loadAccounts: loadSyncAccounts,
    getYnabAccounts: async () => (await getYnabClient().getAccounts(getBudgetId())).accounts,
    readCheck: (id) => readReconcileCheck(path.join(getProjectRoot(), ...CHECKS_DIR), id),
    readRecord: (id) => readReconcileRecord(path.join(getProjectRoot(), ...RECONCILED_DIR), id),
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

  const views: ReconcileAccountView[] = [];
  for (const mapping of loaded.mappings) {
    const ynab = ynabAccounts.get(mapping.ynabAccountId);
    if (!ynab) continue;
    const check = await deps.readCheck(mapping.ynabAccountId);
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
