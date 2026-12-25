/**
 * Pure view-model for the Sync screen.
 *
 * Framework-free and dependency-free (no fs / fetch / Date.now) so the existing
 * Jest runner tests it (`npm run test:sync`) and the web app imports it via the
 * `@sync/*` alias. This module owns the canonical `SyncPlanItem` shape; the web
 * `<SyncProgress>` component and the `journey-store` import it from here so the
 * model and its presentation can never drift (mirrors how `dashboard-view.ts`
 * owns `DashAccount` / `ProviderKey`).
 *
 * The simulated sync has no real fetch. The plan
 * therefore seeds each account's expected counts from its latest non-imported
 * session summary, which keeps the demo coherent: accounts that already have
 * pending work animate to "N new / N to update" and route to Review; the rest
 * animate to "All matched" and fall back to the dashboard.
 */

import {
  toProviderKey,
  type ProviderKey,
  type DashMappingInput,
  type DashAccount,
} from './dashboard-view.js';
import type { SyncSessionStatus } from './types.js';
import type { DateWindow } from './sync-windows.js';
import { waitingCountsOf, waitingSession, type WaitingCounts } from './waiting-session.js';

/** One row of the Sync screen: an account plus its expected counts. */
export interface SyncPlanItem {
  acct: string; // ynabAccountId — the durable scope id shared with `?accounts=`
  name: string; // ynabAccountName
  provider: ProviderKey;
  fetched: number;
  matched: number;
  neu: number; // new transactions to create
  pending: number; // pending updates
  /** Explicit windows to fetch when retrying only the missing dates of a partial sync. */
  windows?: DateWindow[];
  /** Partial session id this retry is completing, verified before merging. */
  priorSessionId?: string;
}

/** Minimal shape the model needs from a session summary (subset of `SyncSessionSummary`). */
export interface SyncPlanSessionInput {
  ynabAccountId: string;
  ynabAccountName: string;
  status: SyncSessionStatus;
  createdAt: string;
  stats: { totalFetched: number; matched: number; pendingMatches: number; new: number };
  /** Rows still waiting now (`listSyncSessions` computes it); absent → the sync-time `stats`. */
  waiting?: WaitingCounts;
}

/**
 * Build the per-account sync plan by joining account mappings with their session
 * summaries. Output preserves config (mapping) order; mappings whose provider does
 * not normalize are dropped (no renderable tile).
 *
 * Per account, the counts come from its waiting session (`waitingSession`): the LATEST
 * session, if it is not done — the same one the dashboard's `pending` and `/review` use. An
 * account the dashboard flags `review` (pending > 0) therefore always has `neu + pending > 0`
 * here, so "Sync all" routes it to Review rather than bouncing home. `neu`/`pending` are the
 * rows still waiting; `fetched`/`matched` are that session's sync-time stats. An account with
 * no waiting session gets zeros. Sessions join by `ynabAccountId`, falling back to
 * `ynabAccountName` for summaries written before the id field existed.
 */
export function buildSyncPlan(args: {
  mappings: DashMappingInput[];
  sessions: SyncPlanSessionInput[];
}): SyncPlanItem[] {
  const { mappings, sessions } = args;

  const plan: SyncPlanItem[] = [];
  for (const mapping of mappings) {
    const provider = toProviderKey(mapping.provider);
    if (provider === null) continue; // unsupported provider → no renderable tile

    const item: SyncPlanItem = {
      acct: mapping.ynabAccountId,
      name: mapping.ynabAccountName,
      provider,
      fetched: 0,
      matched: 0,
      neu: 0,
      pending: 0,
    };
    const waiting = waitingSession(sessions, {
      id: mapping.ynabAccountId,
      name: mapping.ynabAccountName,
    });
    if (waiting) {
      const counts = waitingCountsOf(waiting);
      item.fetched = waiting.stats.totalFetched;
      item.matched = waiting.stats.matched;
      item.neu = counts.new;
      item.pending = counts.pendingUpdates;
    }
    plan.push(item);
  }
  return plan;
}

/**
 * The plan item for syncing ONE account from the dashboard. Today the lookup ALWAYS hits by
 * construction — `GET /api/dashboard` builds the plan and the accounts from the same mappings
 * with the same provider filter — so the fallback is a structural guard: the two are computed
 * independently, and a drift would otherwise hand `/sync` an EMPTY plan, which bounces straight
 * back to the dashboard with no message. On a miss a zero-count item is derived from the
 * account itself. Null only when neither knows the id.
 */
export function planItemFor(
  plan: readonly SyncPlanItem[],
  accounts: ReadonlyArray<Pick<DashAccount, 'id' | 'name' | 'provider'>>,
  id: string
): SyncPlanItem | null {
  const item = plan.find((p) => p.acct === id);
  if (item) return item;
  const account = accounts.find((a) => a.id === id);
  if (!account) return null;
  return {
    acct: account.id,
    name: account.name,
    provider: account.provider,
    fetched: 0,
    matched: 0,
    neu: 0,
    pending: 0,
  };
}
