/**
 * Builders for the sync worker's orchestrator inputs: one account's `AccountSyncInput`, a
 * `JobSpec`, and `SyncJobDeps` / `YnabPort` fakes whose every port answers empty-but-valid.
 * Shared by the `sync-cli-core*.test.ts` files and the fake-bank benchmark
 * (`sync-all-benchmark.test.ts`); `runJob` runs a whole job on a counting clock.
 */
import type { AccountSyncInput } from '../run-account-sync.js';
import type { JobSpec, SyncEvent } from '../sync-events.js';
import {
  runSyncJob,
  type ScraperFetchResult,
  type ScraperPort,
  type SyncJobDeps,
  type YnabPort,
} from '../sync-cli-core.js';
import { createTimingRecorder, type SpanOutcome, type TimingSpan } from '../sync-timings.js';
import type { ProviderRules } from '../provider-rules.js';
import type { CategoryRules } from '../category-rules.js';
import type { PayeeAliasStore } from '../payee-aliases.js';
import { EMPTY_DECISION_LOOKUP } from '../sync-decisions.js';
import type { EventFields, WorkerLog } from '../log-file.js';
import type { WorkerEventName } from '../log-events.js';
import type { ScrapedTransaction } from '../../../mcp-servers/israeli-banks/src/types.js';

/** The fixed run clock the job builders use: "today" is 2026-05-31 in Israel. */
export const JOB_NOW = Date.parse('2026-05-31T12:00:00.000Z');

export function accountInput(overrides: Partial<AccountSyncInput> = {}): AccountSyncInput {
  return {
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Max - 7101',
    provider: 'max',
    startDate: '2026-03-01',
    ...overrides,
  };
}

export function jobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    budgetId: 'last-used',
    sessionsDir: '/tmp/sessions',
    historySinceDate: '2026-01-01',
    staggerMs: 0,
    showBrowser: false,
    accounts: [],
    credentials: { ynabAccessToken: 'SENTINEL_YNAB_TOKEN', banks: {} },
    ...overrides,
  };
}

/** A `YnabPort` whose every method returns an empty-but-valid response. */
export function ynabPort(overrides: Partial<YnabPort> = {}): YnabPort {
  return {
    getTransactions: () => Promise.resolve({ transactions: [] }),
    getCategories: () => Promise.resolve({ category_groups: [] }),
    getPayees: () => Promise.resolve({ payees: [] }),
    getAccounts: () => Promise.resolve({ accounts: [] }),
    ...overrides,
  };
}

const EMPTY_PROVIDER_RULES: ProviderRules = { providers: {} };
const EMPTY_CATEGORY_RULES: CategoryRules = { rules: [] };
const EMPTY_ALIAS_STORE: PayeeAliasStore = { aliases: {} };

/**
 * `SyncJobDeps` with empty stores and a scraper that is never expected to run. `runAccount`
 * is deliberately left unset, mirroring production (`deps.runAccount ?? runAccountSync`).
 */
export function jobDeps(overrides: Partial<SyncJobDeps> = {}): SyncJobDeps {
  return {
    ynab: ynabPort(),
    scraperFor: () => ({ fetchTransactions: () => Promise.reject(new Error('unused')) }),
    loadProviderRules: () => Promise.resolve(EMPTY_PROVIDER_RULES),
    loadCategoryRules: () => Promise.resolve(EMPTY_CATEGORY_RULES),
    loadAliasStore: () => Promise.resolve(EMPTY_ALIAS_STORE),
    loadDecisionLookup: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
    loadLoginOutcomes: () => Promise.resolve(new Map()),
    writeSession: (session) => Promise.resolve(`/tmp/${session.id}.json`),
    closeSupersededSessions: () => Promise.resolve([]),
    logDiag: (): void => {},
    sleep: () => Promise.resolve(),
    now: () => JOB_NOW,
    isCancelled: () => false,
    ...overrides,
  };
}

/**
 * A bank that answers each login with the next scripted result and records each login as
 * `provider/itemName`. A login past the end of the script throws, so an extra sign-in fails
 * the test that did not expect it.
 */
export function scriptedScraper(
  results: readonly ScraperFetchResult[]
): ScraperPort & { logins: string[] } {
  const queue = [...results];
  const logins: string[] = [];
  return {
    logins,
    fetchTransactions: (provider, _start, _end, itemName): Promise<ScraperFetchResult> => {
      logins.push(`${provider}/${itemName}`);
      const next = queue.shift();
      if (!next) throw new Error(`unexpected login ${provider}/${itemName}`);
      return Promise.resolve(next);
    },
  };
}

/** One bank row as a scraper returns it: a completed ILS charge on 2026-05-10 (Israel). */
export function scrapedTxn(overrides: Partial<ScrapedTransaction> = {}): ScrapedTransaction {
  return {
    type: 'normal',
    date: '2026-05-09T21:00:00.000Z',
    processedDate: '2026-05-09T21:00:00.000Z',
    originalAmount: -10,
    originalCurrency: 'ILS',
    chargedAmount: -10,
    description: 'Shop',
    status: 'completed',
    ...overrides,
  };
}

/** One record the worker logged, as its code gave it. */
export interface WorkerLogged {
  event: WorkerEventName;
  fields: EventFields<WorkerEventName>;
}

/** A `WorkerLog` that keeps what it is given. */
export function workerLogRecorder(): { log: WorkerLog; logged: WorkerLogged[] } {
  const logged: WorkerLogged[] = [];
  return { logged, log: (event, fields) => logged.push({ event, fields }) };
}

/** What `runJob` saw: every event, each pause asked for, the server log and the spans. */
export interface JobRun {
  logged: WorkerLogged[];
  events: SyncEvent[];
  sleeps: number[];
  diag: string[];
  spans: TimingSpan[];
}

/**
 * Run `runSyncJob` over `accounts` against `bank`, with the real 45 s same-bank pause on a
 * clock that each pause advances at once (nothing waits), and `history` as each login's last
 * recorded attempt.
 */
export async function runJob(
  accounts: AccountSyncInput[],
  bank: ScraperPort,
  options: {
    history?: Map<string, SpanOutcome>;
    staggerMs?: number;
    isCancelled?: () => boolean;
    onSleep?: () => void;
    runAccount?: SyncJobDeps['runAccount'];
    /** Over everything else, for a port the options above do not name. */
    deps?: Partial<SyncJobDeps>;
    spec?: Partial<JobSpec>;
  } = {}
): Promise<JobRun> {
  const events: SyncEvent[] = [];
  const sleeps: number[] = [];
  const diag: string[] = [];
  const { log, logged } = workerLogRecorder();
  let t = 0;
  const timer = createTimingRecorder(() => t);
  await runSyncJob(
    jobSpec({ accounts, staggerMs: options.staggerMs ?? 45_000, ...options.spec }),
    jobDeps({
      scraperFor: () => bank,
      loadLoginOutcomes: () => Promise.resolve(options.history ?? new Map()),
      sleep: (ms) => {
        sleeps.push(ms);
        t += ms;
        options.onSleep?.();
        return Promise.resolve();
      },
      logDiag: (line) => diag.push(line),
      log,
      ...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
      ...(options.runAccount ? { runAccount: options.runAccount } : {}),
      timer,
      ...options.deps,
    }),
    (e) => events.push(e)
  );
  return { events, sleeps, diag, logged, spans: timer.spans() };
}
