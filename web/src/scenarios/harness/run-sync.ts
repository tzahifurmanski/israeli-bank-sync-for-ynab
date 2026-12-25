/**
 * The scenario suite's `runSyncJob` wiring — mirrors
 * `scripts/sync-cli.ts:59-81` (the real worker's `SyncJobDeps` assembly) minus the
 * two real adapters (`ScraperClient`/`YnabClient`), which a scenario supplies as
 * `FakeScraper`/`FakeYnab` instead. Everything else — the rule/alias/decision
 * loaders and the session writer — is the REAL fs-backed module,
 * rooted at the scenario's temp `config`/`data` dirs.
 */
import { runSyncJob, type SyncJobDeps, type ScraperPort, type YnabPort } from '@sync/sync-cli-core';
import type { AccountSyncInput } from '@sync/run-account-sync';
import { loadProviderRules } from '@sync/provider-rules';
import { loadCategoryRules } from '@sync/category-rules-io';
import { loadAliasStore } from '@sync/payee-aliases';
import { loadDecisionLookup } from '@sync/sync-decisions-io';
import { loadLoginOutcomes } from '@sync/sync-timings-io';
import { loadPriorSyncSession, writeSyncSession } from '@sync/session-writer';
import { writeReconcileCheck } from '@sync/reconcile-check-io';
import type { JobSpec, SyncEvent } from '@sync/sync-events';
import { closeSupersededSessionsFor } from '@/lib/session-store';

/** The card account every scenario without an explicit `spec({accounts})` syncs. */
export const MAX_ACCOUNT: AccountSyncInput = {
  ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
  ynabAccountName: 'Max - 7101 (A)',
  provider: 'max',
  startDate: '2026-05-01',
};

/** The Hapoalim checking account (6-month windows — fewer logins for an interactive provider). */
export const POALIM_ACCOUNT: AccountSyncInput = {
  ynabAccountId: 'aa000003-0000-4000-8000-000000000003',
  ynabAccountName: 'Checking - Poalim',
  provider: 'hapoalim',
  startDate: '2026-05-01',
  maxMonths: 6,
};

/** A minimal, valid `JobSpec` for `runSyncJob` — one account (`MAX_ACCOUNT`) unless overridden. */
export function makeJobSpec(sessionsDir: string, over?: Partial<JobSpec>): JobSpec {
  return {
    budgetId: 'last-used',
    sessionsDir,
    historySinceDate: '2026-01-01',
    staggerMs: 0,
    showBrowser: false,
    accounts: [MAX_ACCOUNT],
    credentials: { ynabAccessToken: 'scenario-token', banks: {} },
    ...over,
  };
}

export interface RunSyncResult {
  events: SyncEvent[];
  diag: string[];
  sessionIds: string[];
}

/** Run one `runSyncJob` call, rooted at `root.configDir`/`root.dataDir`, against the injected
 *  `FakeScraper`/`FakeYnab`. Collects every emitted event + diagnostic line, and the ids of any
 *  sessions actually written (from `session` events). */
export async function runSync(
  root: { configDir: string; dataDir: string },
  spec: JobSpec,
  deps: { scraper: ScraperPort; ynab: YnabPort }
): Promise<RunSyncResult> {
  const events: SyncEvent[] = [];
  const diag: string[] = [];

  const jobDeps: SyncJobDeps = {
    ynab: deps.ynab,
    scraperFor: () => deps.scraper,
    loadProviderRules: () => loadProviderRules(root.configDir),
    loadCategoryRules: () => loadCategoryRules(root.configDir),
    loadAliasStore: () => loadAliasStore(root.configDir),
    loadDecisionLookup: () => loadDecisionLookup(root.dataDir),
    writeSession: (session, sessionsDir) => writeSyncSession(session, sessionsDir),
    loadPriorSession: (accountId, priorSessionId, expectedMissingWindows, sessionsDir) =>
      loadPriorSyncSession(accountId, priorSessionId, expectedMissingWindows, sessionsDir),
    // As in the real worker: a check job calls it, and a sync whose spec names `checksDir`.
    writeCheck: writeReconcileCheck,
    // As in the real worker: the retry guard reads the job's timing reports (none here unless
    // the spec names a folder, so no history and no retry).
    loadLoginOutcomes: () => loadLoginOutcomes(spec.timingsDir),
    logDiag: (line) => diag.push(line),
    sleep: () => Promise.resolve(),
    now: () => Date.now(),
    isCancelled: () => false,
  };

  await runSyncJob(spec, jobDeps, (e) => events.push(e));

  const sessionIds = events
    .filter((e) => e.type === 'session')
    .map((e) => e.sessionId)
    .filter((id): id is string => id !== undefined);

  for (const id of sessionIds) {
    await closeSupersededSessionsFor(id);
  }

  return { events, diag, sessionIds };
}
