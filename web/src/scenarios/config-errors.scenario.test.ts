// @vitest-environment node
/**
 * Scenario: a broken `config/accounts.json` is named on BOTH screens (DECISIONS #122). The
 * dashboard says the file cannot be used and why; a sync started anyway (a dashboard loaded
 * before the file broke) fails as one job-level config error, and `/sync` paints every planned
 * row from it instead of leaving them "queued". Neither ever repeats a value from the file.
 *
 * Real routes, real loaders, real validator; only the project root and YNAB are mocked (no
 * worker is spawned: the job fails before any spawn).
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { SEED_ACCOUNTS_JSON } from './harness/seeds';
import { dashboard, startSync, syncStatus } from './harness/routes';
import { mapJobStateToSnapshot } from '@/lib/sync-runner';
import { __resetJobsForTests } from '@/lib/sync-jobs';
import { CONFIG_GUIDANCE } from '@sync/config-files';
import type { JobState } from '@sync/sync-events';
import type { SyncPlanItem } from '@sync/sync-plan';

/** Secret-shaped, so an echo of the file would show. */
const SECRET = 'S3CR3T-4580-7101';

interface DashboardBody {
  accounts: unknown[];
  configStatus: string;
  configReason?: string;
}

describe('scenario: a broken config/accounts.json is named on the dashboard and on /sync', () => {
  let s: Scenario;

  beforeEach(async () => {
    __resetJobsForTests();
    s = await makeScenario(current, { accountsJson: SEED_ACCOUNTS_JSON });
  });
  afterEach(async () => {
    __resetJobsForTests();
    await cleanupScenario(s);
  });

  it('the dashboard names the file and the place; the sync fails as one config error painting every planned row', async () => {
    // The dashboard as it was loaded while the file was good: this is the plan /sync gets.
    const before = await dashboard<{ plan: SyncPlanItem[] }>();
    const plan = before.body.plan;
    expect(plan).toHaveLength(2);

    // Then the file breaks: a hand edit leaves an unquoted value behind.
    const broken = JSON.stringify(SEED_ACCOUNTS_JSON, null, 2).replace(
      '"budgetName": "Scenario Budget"',
      `"budgetName": ${SECRET}`
    );
    await writeFile(path.join(s.configDir, 'accounts.json'), broken, 'utf8');

    const after = await dashboard<DashboardBody>();
    expect(after.status).toBe(200);
    expect(after.body.accounts).toEqual([]);
    expect(after.body.configStatus).toBe('invalid');
    expect(after.body.configReason).toBe(
      'is not valid JSON at line 2, column 17: unexpected character'
    );

    const started = await startSync<{ jobId: string }>(plan.map((p) => p.acct));
    expect(started.status).toBe(200);
    const polled = await syncStatus<JobState>(started.body.jobId);
    expect(polled.status).toBe(200);
    const message =
      'config/accounts.json is not valid JSON at line 2, column 17: unexpected character. ' +
      CONFIG_GUIDANCE.accounts.fix;
    expect(polled.body).toMatchObject({
      status: 'error',
      accounts: [],
      error: { type: 'config', message },
    });

    // What /sync renders from it: every planned row failed with the config error, and the
    // job-level error for the banner.
    const snapshot = mapJobStateToSnapshot(plan, polled.body);
    expect(snapshot.jobError).toEqual({ type: 'config', message });
    expect(snapshot.statuses.map((row) => [row.phase, row.errorType, row.error])).toEqual([
      ['error', 'config', message],
      ['error', 'config', message],
    ]);

    expect(JSON.stringify([after.body, polled.body])).not.toContain(SECRET);
  });

  it('an account at a bank the app does not sync is a config error on both screens, never a missing tile', async () => {
    const before = await dashboard<{ plan: SyncPlanItem[] }>();
    const plan = before.body.plan;

    // The scraper library knows Leumi; the app does not sync it (DECISIONS #147).
    const [checking, card] = SEED_ACCOUNTS_JSON.mappings;
    const withLeumi = {
      ...SEED_ACCOUNTS_JSON,
      mappings: [checking, { ...card, provider: 'leumi' }],
    };
    await writeFile(path.join(s.configDir, 'accounts.json'), JSON.stringify(withLeumi), 'utf8');

    const reason =
      'does not match config/accounts.schema.json at /mappings/1/provider: must be a provider ' +
      'the app syncs (hapoalim, oneZero, max, visaCal, isracard or amex): the app cannot sync ' +
      'another bank or card, so remove the account or change its provider';
    const after = await dashboard<DashboardBody>();
    expect(after.body).toMatchObject({
      accounts: [],
      configStatus: 'invalid',
      configReason: reason,
    });

    const started = await startSync<{ jobId: string }>(plan.map((p) => p.acct));
    const polled = await syncStatus<JobState>(started.body.jobId);
    const message = `config/accounts.json ${reason}. ${CONFIG_GUIDANCE.accounts.fix}`;
    expect(polled.body).toMatchObject({
      status: 'error',
      accounts: [],
      error: { type: 'config', message },
    });
    expect(JSON.stringify([after.body, polled.body])).not.toContain('leumi');
  });
});
