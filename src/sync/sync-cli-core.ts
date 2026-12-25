/**
 * sync-cli-core.ts — extracted, unit-testable helper logic behind the real
 * bank-sync worker (`scripts/sync-cli.ts`, spawned by `POST /api/sync`).
 *
 * `scripts/sync-cli.ts` is the ONLY place `ScraperClient`/`YnabClient`/Puppeteer
 * are imported at runtime (the "puppeteer quarantine" — kept out of the Next.js
 * bundle), which also meant it had zero tests: Jest's roots are `src/`, and the
 * script itself is untestable without a live scraper/YNAB stack. This module
 * pulls the worker's PURE/INJECTABLE helper logic out from under that
 * constraint so it can be unit-tested with fakes — `ScraperPort`/`YnabPort`
 * below are structural subsets of the real clients, so a test never needs the
 * real classes (and never pulls Puppeteer into this module's import graph).
 *
 * `runSyncJob` (below) is the orchestrator itself — the rules-load → YNAB-
 * context → per-account loop → all-done body that used to be `main()`'s tail.
 * `scripts/sync-cli.ts` is now a thin shell: stdin reading, process guards
 * (`worker-lifecycle.ts`), and building the real `SyncJobDeps` (the real `YnabClient`/`ScraperClient`
 * adapters, the fs-backed rule/alias/decision loaders) around a call to
 * `runSyncJob`. Nothing here imports the real clients — `ynab`/`scraperFor`
 * in `SyncJobDeps` are the `YnabPort`/`ScraperPort` structural interfaces
 * above, so this module (and its tests) never need them.
 *
 * Server-only (Node builtins are fine here), but nothing below actually needs
 * `fs`/`fetch` — it stays as pure as `scripts/sync-cli.ts`'s originals were.
 * From `mcp-servers/*` this module imports ONLY types (`ProviderType`,
 * `ScrapedAccount`, `LoginCheckResult`) — never the real `ScraperClient`/`YnabClient` classes.
 */

import {
  resolveCredentialItemName,
  type LoginCheckResult,
  type ProviderType,
  type ScrapedAccount,
} from '../../mcp-servers/israeli-banks/src/types.js';
import {
  normalizeProviderTransaction,
  buildPayeeCategoryMap,
  buildSplitShapeMap,
} from './matcher.js';
import { israelDayStartMs, israelDayEndMs, israelYmd, YMD_RE } from './calendar.js';
import { ISRACARD_FAMILY } from './sync-windows.js';
import type {
  ProviderTransaction,
  SyncSession,
  PayeeCategoryMapping,
  SyncSessionCategory,
  SplitShape,
  ResolvedRowDirective,
} from './types.js';
import { runAccountSync, type AccountSyncInput, type AccountSyncDeps } from './run-account-sync.js';
import { captureForCheck, type CheckCapture } from './sync-check-capture.js';
import type { PriorSessionResult, SessionOrigin } from './session-writer.js';
import type { DateWindow } from './sync-windows.js';
import type { UserPreferences } from './preferences.js';
import { runCheckBody } from './run-account-check.js';
import type { ReconcileCheck } from './reconcile-check.js';
import { NO_WORKER_LOG, type WorkerLog } from './log-file.js';
import { redact, registerSecretValues } from './redact.js';
import { isSyncProvider } from './sync-providers.js';
import { BALANCE_BASIS } from './provider-balance.js';
import {
  OFF_CYCLE_PROVIDERS,
  parseBills,
  parseOffCycleDebits,
  type ProviderBill,
  type ProviderOffCycleDebit,
} from './provider-bills.js';
import {
  WORKER_BROWSER_ARGS,
  describeScraperError,
  collectJobSecretValues,
  buildSetupFailureEvents,
  INTERACTIVE_PROVIDERS,
  jobErrorEvent,
  retryableSignInFailure,
  shouldRetrySignIn,
} from './sync-events.js';
import { isConfigFileError } from './config-files.js';
import type { SyncEvent, SyncErrorType, JobSpec, RetryableSignInFailure } from './sync-events.js';
import { mapYnabTransactions, mapCategories, mapPayees } from './ynab-map.js';
import type { RawYnabTxn, RawCategoryGroup, RawPayee } from './ynab-map.js';
import { buildAliasLookup } from './payee-aliases.js';
import type { PayeeAliasStore } from './payee-aliases.js';
import {
  classifyProviderRows,
  resolveDirectives,
  collectTransferTargetRefs,
} from './provider-rules.js';
import type { ProviderRules, TransferTargetRef } from './provider-rules.js';
import { indexAccounts, lookupTarget, type TargetIndex } from './account-names.js';
import type { CategoryRules } from './category-rules.js';
import type { DecisionLookup } from './sync-decisions.js';
import {
  NO_SPAN,
  NO_TIMING,
  timed,
  createProgressMarks,
  scraperPhaseSpans,
  type SpanAttrs,
  type SpanHandle,
  type SpanOutcome,
  type TimingRecorder,
} from './sync-timings.js';

// ---------------------------------------------------------------------------
// Ports — structural subsets of the real ScraperClient/YnabClient, so this
// module (and its tests) never import the real classes.
// ---------------------------------------------------------------------------

/** Mirrors `ScraperResult` (`mcp-servers/israeli-banks/src/types.ts`), expressed structurally
 *  here rather than imported, so this module has no coupling to the scraper client's own
 *  result type beyond the fields it actually reads. */
export interface ScraperFetchSuccess {
  success: true;
  accounts: ScrapedAccount[];
  loginCheck?: LoginCheckResult;
}
export interface ScraperFetchFailure {
  success: false;
  errorType: string;
  errorMessage: string;
  loginCheck?: LoginCheckResult;
  /** What the scraper library threw, if it did: for the log, with its stack and causes. */
  thrown?: unknown;
}
export type ScraperFetchResult = ScraperFetchSuccess | ScraperFetchFailure;

/** Structural subset of `ScraperClient` the worker uses — matches `ScraperClient.fetchTransactions`. */
export interface ScraperPort {
  fetchTransactions(
    provider: ProviderType,
    startDate: Date,
    endDate?: Date,
    itemName?: string,
    /** The scraper library's progress events (`LOGGING_IN`, …); the worker times a login by them. */
    onProgress?: (type: string) => void,
    /** `keepAllRows` is set only for a bill-basis card (decision 0163); see `FetchOptions`. */
    options?: FetchOptions
  ): Promise<ScraperFetchResult>;
}

/** What a window fetch may ask of the scraper beyond its dates. */
export interface FetchOptions {
  /**
   * Keep every row the bank returns, past the window's start and its end. Only a bill-basis
   * card sets it: for its check, and for the one window of a sync that ends today, where
   * `captureForCheck` cuts the rows back to the window before the sync sees them.
   */
  keepAllRows?: boolean;
}

/** Raw account shape read off `YnabClient.getAccounts`, as used to build `transferTargets`. */
export interface YnabAccountRaw {
  id: string;
  name: string;
  transfer_payee_id: string;
  deleted: boolean;
  closed: boolean;
  /** YNAB's cleared balance in milliunits; a check stores it, a check job's or a sync's. */
  cleared_balance?: number;
  /** When the account was last reconciled in YNAB (ISO instant); null before the first. */
  last_reconciled_at?: string | null;
}

/**
 * Structural subset of `YnabClient` the worker's `main()` uses. Declared here;
 * consumed by `runSyncJob` below. Response shapes match
 * what the script feeds to `mapYnabTransactions`/`mapCategories`/`mapPayees`
 * (the `Raw*` types those mappers already declare, keeping this module
 * decoupled from `src/ynab`'s own response types) and the accounts
 * array used to build `transferTargets`.
 */
export interface YnabPort {
  getTransactions(
    budgetId: string,
    options?: { accountId?: string; sinceDate?: string }
  ): Promise<{ transactions: RawYnabTxn[] }>;
  getCategories(budgetId: string): Promise<{ category_groups: RawCategoryGroup[] }>;
  getPayees(budgetId: string): Promise<{ payees: RawPayee[] }>;
  getAccounts(budgetId: string): Promise<{ accounts: YnabAccountRaw[] }>;
}

// ---------------------------------------------------------------------------
// JobSpec parsing + secret registration
// ---------------------------------------------------------------------------

/**
 * Parse and validate the JobSpec read off stdin. Verbatim from
 * `scripts/sync-cli.ts`'s `main()`.
 *
 * The raw stdin text holds secrets (see `JobSpec`'s doc comment in
 * `sync-events.ts`) — a parse failure must NEVER surface any part of it.
 * Node's `JSON.parse` error message QUOTES A SNIPPET of the offending input,
 * so on failure we discard that message entirely and throw a generic one
 * instead. This is defense in depth: a malformed-JSON error is the one
 * failure mode that can happen before `registerSecretValues` has run.
 *
 * Guards the exact shape `collectJobSecretValues`/`YnabClient` need. A
 * missing/empty `ynabAccessToken` would make `YnabClient` silently fall back
 * to `op read` IN THE DETACHED CHILD — the exact failure this pipeline
 * eliminates — and a missing `banks` would throw an uncontrolled TypeError
 * out of `collectJobSecretValues`. `banks` may legitimately be an EMPTY
 * object (no bank credentials needed this run); it must not be required
 * non-empty. Messages stay generic/constant — this runs before
 * `registerSecretValues`, so never interpolate any part of `spec` here.
 */
export function parseJobSpec(raw: string): JobSpec {
  let spec: JobSpec;
  try {
    spec = JSON.parse(raw) as JobSpec;
  } catch {
    // Binding-less catch ON PURPOSE — never `catch (err)` + `{ cause: err }` here: V8's
    // JSON.parse SyntaxError message quotes a snippet of the raw input, and the raw input
    // is the credential bundle. (ESLint's preserve-caught-error stays silent only because
    // there is no binding.)
    throw new Error('invalid JobSpec JSON on stdin');
  }
  if (
    !spec.credentials ||
    typeof spec.credentials !== 'object' ||
    typeof spec.credentials.ynabAccessToken !== 'string' ||
    spec.credentials.ynabAccessToken.length === 0
  ) {
    throw new Error('invalid JobSpec: missing or empty credentials.ynabAccessToken');
  }
  if (
    !spec.credentials.banks ||
    typeof spec.credentials.banks !== 'object' ||
    Array.isArray(spec.credentials.banks)
  ) {
    throw new Error('invalid JobSpec: credentials.banks must be an object');
  }
  return spec;
}

/**
 * `parseJobSpec` + secret registration, fused so registration is
 * STRUCTURALLY first — every raw secret value must be registered BEFORE
 * anything else can log or emit text derived from user/provider input. The
 * worker calls this immediately after reading stdin; nothing should call
 * `parseJobSpec` directly in production for that reason.
 */
export function prepareJobSpec(raw: string): JobSpec {
  const spec = parseJobSpec(raw);
  registerSecretValues(collectJobSecretValues(spec.credentials));
  return spec;
}

// ---------------------------------------------------------------------------
// Event emission
// ---------------------------------------------------------------------------

/**
 * Build the worker's `emit` function around an injected line writer (the real
 * worker writes to `process.stdout`; tests inject a recorder). Redacts ONLY
 * `event.message` when present — the rest of a `SyncEvent` never carries
 * secret-shaped text — and writes one `JSON.stringify(event) + '\n'` per call.
 */
export function makeEmitter(write: (line: string) => void): (event: SyncEvent) => void {
  return (event: SyncEvent): void => {
    const safe: SyncEvent = event.message ? { ...event, message: redact(event.message) } : event;
    write(JSON.stringify(safe) + '\n');
  };
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export type PickAccountResult = { account: ScrapedAccount | undefined } | { error: string };

const digitsOf = (s: string): string => s.replace(/\D/g, '');
const last4 = (n: string | undefined): string => (n ? `…${digitsOf(n).slice(-4)}` : '(no number)');

const describeSeen = (accounts: ScrapedAccount[]): string =>
  accounts.length ? accounts.map((a) => last4(a.accountNumber)).join(', ') : 'none';

/**
 * Pick the scraped account to import for one mapping — and NEVER guess. A card login returns
 * every card on that login (Isracard-Sam → 7105 / 7106 / 7109); importing the wrong one
 * writes card A's rows into card B's YNAB account, silently. Before this contract, a configured
 * number that matched nothing fell back to `accounts[0]` — pinned as "correct" by a test this
 * change flips.
 *
 * - With `providerAccountNumber`: match by DIGIT SUFFIX (the owner configures a card's last
 *   digits; `includes` also matched a card whose number merely CONTAINED them elsewhere). A miss
 *   — an ambiguous multi-match — or a value with no digits at all (which would otherwise
 *   `endsWith('')`-match every account) is an error naming the configured suffix and every
 *   scraped account masked to its last 4 digits (never the full number).
 * - Without it: exactly one scraped account → that one; none → `{ account: undefined }` (nothing
 *   to import, not an error); more than one → an error telling the owner to set
 *   `providerAccountNumber` rather than guessing which card they meant.
 */
export function pickAccount(
  accounts: ScrapedAccount[],
  providerAccountNumber?: string
): PickAccountResult {
  if (providerAccountNumber) {
    const want = digitsOf(providerAccountNumber);
    // A configured value with NO digits (e.g. a typo like "abcd") makes `want` the empty
    // string — and `''.endsWith('')` is true for every account, so with exactly one scraped
    // account that would silently "match" it unverified: the exact guess this function exists
    // to remove. Reject it explicitly rather than falling through to the filter below. The
    // value itself is not repeated: it holds no digits to mask.
    if (!want) {
      return {
        error:
          'providerAccountNumber has no digits in it. Edit config/accounts.json: set it to ' +
          "the last digits of this account's number.",
      };
    }
    const matches = accounts.filter(
      (a) => a.accountNumber && digitsOf(a.accountNumber).endsWith(want)
    );
    if (matches.length === 1) return { account: matches[0] };
    const seen = describeSeen(accounts);
    return matches.length === 0
      ? {
          error:
            `providerAccountNumber "${last4(providerAccountNumber)}" matches none of the accounts ` +
            `this login returned (${seen}). Edit config/accounts.json: set it to the last digits ` +
            'of one of them.',
        }
      : {
          error:
            `providerAccountNumber "${last4(providerAccountNumber)}" matches ${matches.length} of ` +
            `the accounts this login returned (${seen}). Edit config/accounts.json: use more ` +
            'digits.',
        };
  }
  if (accounts.length <= 1) return { account: accounts[0] };
  const seen = describeSeen(accounts);
  return {
    error:
      `This login returned ${accounts.length} accounts (${seen}) and this mapping has no ` +
      'providerAccountNumber. Edit config/accounts.json: set providerAccountNumber to the last ' +
      'digits of the one this YNAB account is for, so the right card is imported.',
  };
}

/**
 * Scrape-window bounds as Israel wall-clock instants. Every scraper stamps a row with
 * `moment(<bank date>).toISOString()` — the scraping host's LOCAL midnight — and filters
 * `startDate <= txnDate <= endDate` on those instants. A UTC-midnight start (`2026-05-01T00:00Z`)
 * sat 3 hours AFTER the May-1 rows' instant (`2026-04-30T21:00Z`) on an Israel-time host, so the
 * window's first day was silently dropped, while a UTC end-of-day let the next day's rows in.
 * Israel bounds are exact on an Israel host and still enclose the UTC-midnight instants a
 * UTC host would produce (start ≤ 00:00Z, end ≥ 00:00Z of the same day). Only a host whose UTC
 * offset EXCEEDS Israel's current (season-dependent) offset would stamp a day's rows before
 * that day's Israel start — e.g. a fixed UTC+3 host during Israel's winter.
 *
 * The last window ends on Israel's today (`splitDateRange` and `syncLookbackStart` both read
 * `israelYmd(now)`, DECISIONS #124), so its end bound is the end of the Israel day now under
 * way, and a run between Israel midnight and the UTC date change fetches the rows posted since
 * midnight.
 */
export function toDate(ymd: string, endOfDay: boolean): Date {
  return new Date(endOfDay ? israelDayEndMs(ymd) : israelDayStartMs(ymd));
}

/**
 * Scrape timeout for interactive providers — generous (10 min) because the user
 * has to notice the window, sign in, and type an SMS code. Threads through
 * `ScraperClientConfig.timeout` → the library's `timeout` option (headless runs
 * keep the client default of 120s).
 */
export const INTERACTIVE_TIMEOUT_MS = 600_000;

/**
 * A classified failure. A scraper failure the worker may repeat also carries which one it is
 * (`retryableSignInFailure`: a rejected sign-in, DECISIONS #96, or a Cal dashboard that never
 * loaded, DECISIONS #106), for the retry guard in `fetchWindowWithRetry`.
 */
export function makeSyncError(
  type: SyncErrorType,
  message: string,
  signInFailure?: RetryableSignInFailure
): Error & { syncErrorType: SyncErrorType; signInFailure?: RetryableSignInFailure } {
  return Object.assign(
    new Error(message),
    signInFailure !== undefined ? { syncErrorType: type, signInFailure } : { syncErrorType: type }
  );
}

/**
 * Pause before another sign-in to the same bank: the `staggerMs` spacing, recorded as a `pause`
 * span under `parent`. The one rule for it: between accounts, between one account's windows,
 * and before repeating a failed sign-in (`reason: 'retry'`). Each caller checks for a cancel
 * after it, in its own way.
 */
export async function sameBankPause(
  parent: SpanHandle,
  attrs: SpanAttrs,
  staggerMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  if (staggerMs <= 0) return;
  const pause = parent.child('pause', attrs);
  await sleep(staggerMs);
  pause.end();
}

// ---------------------------------------------------------------------------
// Scraper selection
// ---------------------------------------------------------------------------

export { WORKER_BROWSER_ARGS } from './sync-events.js';

/** Config shape passed to the injected scraper factory — mirrors `ScraperClientConfig`. */
export interface ScraperFactoryConfig {
  credentials: Record<string, Record<string, string>>;
  showBrowser: boolean;
  timeout?: number;
  /** Always `WORKER_BROWSER_ARGS`: required, so no worker scraper can launch without it. */
  args: readonly string[];
}

/**
 * Build the worker's `scraperFor` provider→scraper selector.
 *
 * HEADLESS_PROVIDERS / INTERACTIVE_PROVIDERS (the shared contract in
 * `sync-events.ts`) select the headless vs. visible-browser client. Worker
 * mechanics worth knowing here: the detached child shares the macOS GUI
 * session (`detached` only changes the process group), so the Chromium
 * window pops on the user's screen; for Hapoalim the first in-app run IS the
 * one-time device registration — subsequent runs usually skip the SMS step
 * but still show the window while `showBrowser` is set.
 *
 * The DEFAULT scraper is built eagerly with the job's `showBrowser` flag. A
 * second scraper for `INTERACTIVE_PROVIDERS` members is built LAZILY and
 * memoized (visible browser + `INTERACTIVE_TIMEOUT_MS`) — a headless-only job
 * never constructs it, so nothing changes for those runs. Both launch Chromium with
 * `WORKER_BROWSER_ARGS`.
 */
export function makeScraperSelector(
  makeScraper: (cfg: ScraperFactoryConfig) => ScraperPort,
  banks: Record<string, Record<string, string>>,
  showBrowser: boolean
): (provider: string) => ScraperPort {
  const scraper = makeScraper({ credentials: banks, showBrowser, args: WORKER_BROWSER_ARGS });
  let interactiveScraper: ScraperPort | null = null;
  return (provider: string): ScraperPort => {
    if (!INTERACTIVE_PROVIDERS.has(provider)) return scraper;
    interactiveScraper ??= makeScraper({
      credentials: banks,
      showBrowser: true,
      timeout: INTERACTIVE_TIMEOUT_MS,
      args: WORKER_BROWSER_ARGS,
    });
    return interactiveScraper;
  };
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/**
 * The bank a provider's sign-ins count against: its accounts share one lane, one after another,
 * with the same-bank pause between sign-ins. Isracard and Amex are one bank: one platform, one
 * login page and one bot score, so two sign-ins to them at once is what the pause exists to
 * avoid (DECISIONS #102).
 */
const bankOf = (provider: string): string =>
  ISRACARD_FAMILY.has(provider) ? 'isracard' : provider;

/**
 * Whether the worker can sign in to this provider at all: the providers the app syncs
 * (`SYNC_PROVIDERS`, DECISIONS #147). The accounts schema refuses any other before a job starts,
 * so this is the backstop.
 */
const canSignIn = (provider: string): boolean => isSyncProvider(provider);

/** The 1Password item a login uses: the account's own `itemName`, else the provider's default. */
function loginItemOf(provider: string, itemName: string | undefined): string | undefined {
  return resolveCredentialItemName(provider as ProviderType, itemName) ?? itemName;
}

function loginNameOf(input: AccountSyncInput): string | undefined {
  return loginItemOf(input.provider, input.itemName);
}

/**
 * The login an account signs in with: its provider and 1Password item. Accounts with one key
 * are cards on one login, and they share its sign-ins (DECISIONS #99). A provider the worker
 * cannot sign in to has no login, so each of its accounts stays its own and still pauses.
 */
export function loginKeyOf(provider: string, itemName: string | undefined): string | undefined {
  return canSignIn(provider) ? `${provider}|${loginItemOf(provider, itemName) ?? ''}` : undefined;
}

/**
 * One job's sign-ins, by login and window, so every account on a login shares them
 * (DECISIONS #99). A login returns every card on it: the first account on a login signs in
 * through `recording`, and a later account reads that window's result with `resultFor` and
 * picks its own card. A retry's result replaces the attempt it repeats, so a later account
 * reads how the sign-in finally went.
 */
function sharedSignIns(): {
  recording(scraper: ScraperPort): ScraperPort;
  resultFor(
    input: AccountSyncInput,
    start: string,
    end: string,
    options?: FetchOptions
  ): Promise<ScraperFetchResult> | undefined;
} {
  const results = new Map<string, Promise<ScraperFetchResult>>();
  // The option is part of the key: a fetch that kept every row never answers one that did not,
  // nor the reverse (decision 0163).
  const keyOf = (
    login: string,
    start: Date,
    end: Date | undefined,
    options: FetchOptions | undefined
  ): string =>
    `${login}|${start.getTime()}|${end?.getTime() ?? ''}|${options?.keepAllRows === true ? 'all' : 'filtered'}`;
  return {
    recording: (scraper) => ({
      fetchTransactions: (...args): Promise<ScraperFetchResult> => {
        const result = scraper.fetchTransactions(...args);
        const [provider, startDate, endDate, itemName, , options] = args;
        const login = loginKeyOf(provider, itemName);
        if (login !== undefined) results.set(keyOf(login, startDate, endDate, options), result);
        return result;
      },
    }),
    resultFor: (input, start, end, options): Promise<ScraperFetchResult> | undefined => {
      const login = loginKeyOf(input.provider, input.itemName);
      if (login === undefined) return undefined;
      return results.get(keyOf(login, toDate(start, false), toDate(end, true), options));
    },
  };
}

/**
 * How long an interactive login may stay open without LOGIN_SUCCESS before the worker
 * emits `sign-in-waiting` so the user knows the browser window likely needs them.
 */
export const SIGN_IN_WAIT_THRESHOLD_MS = 20_000;

const LOGIN_SETTLED_MARKS = new Set([
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'TERMINATING',
  'END_SCRAPING',
]);

export interface SignInWaitWatch {
  onWaiting: () => void;
  onSettled?: () => void;
  thresholdMs?: number;
}

/**
 * Real fetch adapter: scrape one window → normalize → ProviderTransaction[]. Throws on failure.
 *
 * The scrape is recorded as a `fetch` span under `parent`, split into its login steps by the
 * library's progress events (`scraperPhaseSpans`); an untimed run passes `NO_SPAN`, which
 * records nothing. A provider refused before any login records nothing either. A Visa Cal
 * span also carries its login check (yes/no only), and `retry` marks the one repeat of a
 * failed sign-in (DECISIONS #96, #106). A failure thrown from here carries its
 * `signInFailure` when the worker may repeat it, which the retry guard reads.
 */
export async function fetchWindowVia(
  scraper: ScraperPort,
  input: AccountSyncInput,
  start: string,
  end: string,
  parent: SpanHandle = NO_SPAN,
  retry = false,
  signInWait?: SignInWaitWatch
): Promise<ProviderTransaction[]> {
  return (
    await fetchWindowDetailVia(
      scraper,
      input,
      start,
      end,
      parent,
      retry,
      NO_WORKER_LOG,
      undefined,
      signInWait
    )
  ).rows;
}

/** `fetchWindowVia`, with the picked card's balance beside its rows (for a balance check). */
async function fetchWindowDetailVia(
  scraper: ScraperPort,
  input: AccountSyncInput,
  start: string,
  end: string,
  parent: SpanHandle,
  retry: boolean,
  log: WorkerLog,
  options?: FetchOptions,
  signInWait?: SignInWaitWatch
): Promise<ScrapedWindow> {
  if (!canSignIn(input.provider)) {
    // The mapping names a provider the schema accepts but the app cannot sign in to.
    throw makeSyncError(
      'config',
      `The app cannot sync provider "${input.provider}" yet. Edit config/accounts.json: ` +
        'remove this account, or map it to a provider the app supports.'
    );
  }

  const interactive = INTERACTIVE_PROVIDERS.has(input.provider);
  const login = loginNameOf(input);
  const span = parent.child('fetch', {
    provider: input.provider,
    ...(login !== undefined ? { login } : {}),
    window: `${start}..${end}`,
    ...(interactive ? { waitsOnUser: true } : {}),
    ...(retry ? { reason: 'retry' as const } : {}),
  });
  const marks = createProgressMarks(() => span.now());
  const startedAt = span.now();
  let outcome: SpanOutcome = 'error';
  let rows: number | undefined;
  let loginAttrs: SpanAttrs = {};
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let emittedWaiting = false;
  const clearWaitTimer = (): void => {
    if (waitTimer !== undefined) {
      clearTimeout(waitTimer);
      waitTimer = undefined;
    }
  };
  const settleWaiting = (): void => {
    clearWaitTimer();
    if (emittedWaiting) {
      emittedWaiting = false;
      signInWait?.onSettled?.();
    }
  };
  if (interactive && signInWait) {
    waitTimer = setTimeout(() => {
      waitTimer = undefined;
      emittedWaiting = true;
      signInWait.onWaiting();
    }, signInWait.thresholdMs ?? SIGN_IN_WAIT_THRESHOLD_MS);
    if (typeof waitTimer.unref === 'function') waitTimer.unref();
  }
  const onProgress = (type: string): void => {
    marks.onProgress(type);
    if (LOGIN_SETTLED_MARKS.has(type)) settleWaiting();
  };
  try {
    const result = await scraper.fetchTransactions(
      input.provider as ProviderType,
      toDate(start, false),
      toDate(end, true),
      input.itemName,
      onProgress,
      // Passed only when set, so every other fetch's call is exactly what it was.
      ...(options?.keepAllRows === true ? [options] : [])
    );
    if (result.loginCheck) loginAttrs = loginCheckAttrs(result.loginCheck);
    const window = span.run(() => scrapedWindow(input, result, { start, end }, log, options));
    outcome = 'ok';
    rows = window.rows.length;
    return window;
  } finally {
    settleWaiting();
    for (const phase of scraperPhaseSpans(startedAt, span.now(), marks.marks(), interactive)) {
      span.add(
        phase.name,
        phase.startMs,
        phase.endMs,
        phase.waitsOnUser ? { waitsOnUser: true } : undefined
      );
    }
    span.end({ outcome, ...(rows !== undefined ? { rows } : {}), ...loginAttrs });
  }
}

/** A login check as span attributes: yes/no and a status, never a value. */
function loginCheckAttrs(check: LoginCheckResult): SpanAttrs {
  return {
    loginSubmitted: check.submitted,
    ...(check.matchesSaved !== undefined ? { loginMatchesSaved: check.matchesSaved } : {}),
    ...(check.status !== undefined ? { loginStatus: check.status } : {}),
  };
}

/** The repeatable sign-in failure a failure thrown by `fetchWindowVia` carries, if any. */
function signInFailureOf(err: unknown): RetryableSignInFailure | undefined {
  if (err && typeof err === 'object' && 'signInFailure' in err) {
    const f = (err as { signInFailure?: unknown }).signInFailure;
    return f === 'rejected' || f === 'dashboardNotLoaded' ? f : undefined;
  }
  return undefined;
}

/**
 * One fetch window as the picked card's rows and, when the scraper gave them, its balance and
 * the balance's date. The balance is the library's own and never read from a row.
 */
export interface ScrapedWindow {
  rows: ProviderTransaction[];
  balance?: number;
  balanceDate?: string;
  /** The card's bills; set only for a bill-basis provider's `keepAllRows` fetch (decision 0163). */
  bills?: ProviderBill[];
  /** Isracard and Amex only, with `bills`: the debits outside the monthly bill. */
  offCycleDebits?: ProviderOffCycleDebit[];
  /** The sign-in listed no account at all, so no rows and no balance are not the bank's answer. */
  noAccount?: true;
}

/**
 * A scrape's result as the account's window; a failure throws, classified. A fetch that kept
 * every row (`keepAllRows`) of a bill-basis card also carries each row's `billingDate`, the
 * bills and (Isracard, Amex) the off-cycle debits. They are for a balance check alone: a sync's
 * rows never have them.
 *
 * It logs what the window alone cannot show: the scraper's own words behind a failure, a sign-in
 * that listed no account, and what was left out (DECISIONS #173).
 */
function scrapedWindow(
  input: AccountSyncInput,
  result: ScraperFetchResult,
  asked: { start: string; end: string },
  log: WorkerLog,
  options?: FetchOptions
): ScrapedWindow {
  const about = { provider: input.provider, accountId: input.ynabAccountId };
  const login = loginNameOf(input);
  if (!result.success) {
    const failure = describeScraperError(
      input.provider,
      result.errorType,
      result.errorMessage,
      resolveCredentialItemName(input.provider as ProviderType, input.itemName)
    );
    const retryable = retryableSignInFailure(input.provider, result.errorType, result.errorMessage);
    log('bank.fetch_failed', {
      msg: `[sync] ${input.provider}: the sign-in or the download failed`,
      ...about,
      error: result.thrown ?? result.errorMessage,
      code: 'BANK_FETCH_FAILED',
      attrs: { scraperError: result.errorType, errorType: failure.type, login, retryable },
    });
    throw makeSyncError(failure.type, failure.message, retryable);
  }

  // Before the pick, which calls it a mistake in the configuration when a card is named there.
  if (result.accounts.length === 0) {
    log('bank.no_account', {
      msg: `[sync] ${input.provider}: the sign-in listed no account, so there are no rows`,
      ...about,
      code: 'BANK_NO_ACCOUNT',
      attrs: { login, window: `${asked.start}..${asked.end}` },
    });
  }
  const picked = pickAccount(result.accounts, input.providerAccountNumber);
  // Never guessed (DECISIONS #33): the mapping in config/accounts.json needs a fix.
  if ('error' in picked) throw makeSyncError('config', picked.error);
  const account = picked.account;
  const keepAllRows = options?.keepAllRows === true;
  const withBills =
    keepAllRows && isSyncProvider(input.provider) && BALANCE_BASIS[input.provider] === 'bill';
  if (!account) return { rows: [], noAccount: true };
  if (account.rowsAfterEnd !== undefined) {
    log('bank.rows_after_window', {
      msg: `[sync] ${input.provider}: left out ${account.rowsAfterEnd} row(s) dated after the window`,
      ...about,
      attrs: { count: account.rowsAfterEnd },
    });
  }
  const dropped = (what: string, count: number): void =>
    log('bank.entries_dropped', {
      msg: `[sync] ${input.provider}: could not read ${count} of the bank's ${what}`,
      ...about,
      code: 'BANK_ENTRIES_DROPPED',
      attrs: { what, count },
    });
  // A plain fetch never reads a row dated outside the window, or one with no readable date: the
  // library's date filter and the client's end filter drop them first. A fetch that keeps every row
  // turns both off, so such a row is left out here instead of failing the account. A date whose
  // Israel day is not `YYYY-MM-DD` (a year below 1000) is unreadable too: a check that stored it
  // could never be compared.
  const from = toDate(asked.start, false).getTime();
  const to = toDate(asked.end, true).getTime();
  const read: { row: ProviderTransaction; hasBillingDay: boolean }[] = [];
  const unreadable: unknown[] = [];
  let undatable = 0;
  for (const t of account.txns) {
    const at = Date.parse(t.date);
    if (keepAllRows && (Number.isNaN(at) || !YMD_RE.test(israelYmd(at)))) {
      undatable++;
      continue;
    }
    try {
      // Optional fields are spread in only when defined — `ScrapedTransaction`'s memo/
      // identifier/category are `?:`, and this module's stricter `exactOptionalPropertyTypes`
      // (unlike the script, which nothing type-checks under this setting) rejects an explicit
      // `memo: undefined` against `normalizeProviderTransaction`'s equally-optional param type.
      const row = normalizeProviderTransaction({
        date: t.date,
        chargedAmount: t.chargedAmount,
        description: t.description,
        type: t.type,
        status: t.status,
        ...(withBills ? { processedDate: t.processedDate, billingDateFrom: true } : {}),
        ...(t.memo !== undefined ? { memo: t.memo } : {}),
        ...(t.identifier !== undefined ? { identifier: t.identifier } : {}),
        ...(t.category !== undefined ? { category: t.category } : {}),
        ...(t.originalAmount !== undefined ? { originalAmount: t.originalAmount } : {}),
        ...(t.originalCurrency !== undefined ? { originalCurrency: t.originalCurrency } : {}),
        ...(t.chargedCurrency !== undefined ? { chargedCurrency: t.chargedCurrency } : {}),
        ...(t.installments !== undefined ? { installments: t.installments } : {}),
      });
      read.push({ row, hasBillingDay: t.processedDate !== undefined });
    } catch (error) {
      // Judged by the two filters' own instants, both ends included: a row inside still fails.
      const outside = at < from || at > to;
      if (!keepAllRows || !outside) throw error;
      unreadable.push(error);
    }
  }
  if (undatable > 0) dropped('rows with no readable date', undatable);
  if (unreadable.length > 0) dropped('rows outside the window', unreadable.length);
  const rows = read.map(({ row }) => row);
  if (withBills) {
    // A row with no billing day is up to no bill, so the check could not say why it is left over.
    const undated = read.filter(
      ({ row, hasBillingDay }) => !row.pending && row.billingDate === undefined && hasBillingDay
    ).length;
    if (undated > 0) dropped('billing days of rows', undated);
  }
  return {
    rows,
    ...(account.balance !== undefined ? { balance: account.balance } : {}),
    ...(account.balanceDate !== undefined ? { balanceDate: account.balanceDate } : {}),
    ...(withBills ? billData(input.provider, account, dropped) : {}),
  };
}

/**
 * A bill-basis card's bills, and its off-cycle debits where its card company has them. `dropped`
 * is told how many of each could not be read.
 */
function billData(
  provider: string,
  account: ScrapedAccount,
  dropped: (what: string, count: number) => void
): Pick<ScrapedWindow, 'bills' | 'offCycleDebits'> {
  const readable = <T>(what: string, raw: unknown[] | undefined, parsed: T[]): T[] => {
    const missing = (raw?.length ?? 0) - parsed.length;
    if (missing > 0) dropped(what, missing);
    return parsed;
  };
  return {
    bills: readable('bills', account.bills, parseBills(account.bills)),
    ...(isSyncProvider(provider) && OFF_CYCLE_PROVIDERS.has(provider)
      ? {
          offCycleDebits: readable(
            'off-cycle debits',
            account.offCycleDebits,
            parseOffCycleDebits(account.offCycleDebits)
          ),
        }
      : {}),
  };
}

/**
 * One fetch window, with the one repeat of a failed sign-in: a rejected password (DECISIONS
 * #96) or a Cal dashboard that never loaded after an accepted sign-in (DECISIONS #106). When
 * `shouldRetrySignIn` holds (Visa Cal, and this login's last attempt succeeded), pause as
 * before any same-bank sign-in and sign in once more in a fresh browser. A second failure
 * fails the window with the usual message. `loginOutcomes` is each login's last attempt (the
 * kept timing reports', then this job's own); every attempt updates it, so a good earlier
 * window counts and a failed repeat turns the next one off.
 */
async function fetchWindowWithRetry(
  input: AccountSyncInput,
  start: string,
  end: string,
  job: {
    scraper: ScraperPort;
    span: SpanHandle;
    loginOutcomes: Map<string, SpanOutcome>;
    /** Logins whose last two attempts failed, or whose only known one did. */
    failingLogins: Set<string>;
    staggerMs: number;
    signInWait?: SignInWaitWatch;
  },
  deps: Pick<SyncJobDeps, 'sleep' | 'isCancelled' | 'logDiag' | 'log'>,
  options?: FetchOptions
): Promise<ScrapedWindow> {
  const login = loginNameOf(input);
  const attempt = async (retry: boolean): Promise<ScrapedWindow> => {
    try {
      const window = await fetchWindowDetailVia(
        job.scraper,
        input,
        start,
        end,
        job.span,
        retry,
        deps.log ?? NO_WORKER_LOG,
        options,
        job.signInWait
      );
      if (login !== undefined) {
        job.loginOutcomes.set(login, 'ok');
        job.failingLogins.delete(login);
      }
      return window;
    } catch (err) {
      if (login !== undefined) {
        if (job.loginOutcomes.get(login) !== 'ok') job.failingLogins.add(login);
        job.loginOutcomes.set(login, 'error');
      }
      throw err;
    }
  };

  const lastOutcome = login !== undefined ? job.loginOutcomes.get(login) : undefined;
  try {
    return await attempt(false);
  } catch (err) {
    const failure = signInFailureOf(err);
    if (!shouldRetrySignIn({ provider: input.provider, failure, lastOutcome })) throw err;
    // silent-ok: `bank.fetch_failed` has this failure already, and the retry is said here.
    const what =
      failure === 'dashboardNotLoaded'
        ? `the bank's dashboard never loaded after the "${login}" sign-in`
        : `the bank rejected the "${login}" sign-in`;
    deps.logDiag(
      `[sync] ${input.provider}: ${what}, which succeeded last time; signing in once more ` +
        `after ${Math.round(job.staggerMs / 1000)} s.`
    );
    await sameBankPause(
      job.span,
      { provider: input.provider, reason: 'retry' },
      job.staggerMs,
      (ms) => deps.sleep(ms)
    );
    if (deps.isCancelled()) {
      throw new Error('Cancelled before this account finished', { cause: err });
    }
    return attempt(true);
  }
}

// ---------------------------------------------------------------------------
// runSyncJob — the worker's orchestrator (formerly `main()`'s tail)
// ---------------------------------------------------------------------------

/**
 * Everything `runSyncJob` needs, injected. The real worker (`scripts/sync-cli.ts`)
 * binds `ynab`/`scraperFor` to the real `YnabClient`/`ScraperClient` adapters
 * (via `makeScraperSelector`) and the loader/IO fields to the real fs-backed
 * modules; tests bind hand-rolled fakes. `runAccount` is a pure test seam —
 * production never sets it, so it defaults to the real `runAccountSync`.
 */
export interface SyncJobDeps {
  ynab: YnabPort;
  scraperFor(provider: string): ScraperPort;
  /**
   * Provider-rules loader — fail-loud: a `ConfigFileError` here ends the job with one
   * `job-error` (type `config`) before any account runs; any other rejection REJECTS
   * `runSyncJob` itself, before any event.
   */
  loadProviderRules(): Promise<ProviderRules>;
  /** Category-conventions loader — same fail-loud contract as `loadProviderRules`. */
  loadCategoryRules(): Promise<CategoryRules>;
  /** Learned payee aliases. Runs inside the YNAB-context try/catch (a failure here is a setup failure, not a rejection). */
  loadAliasStore(): Promise<PayeeAliasStore>;
  /** Sync-decisions ledger. Same try/catch placement as `loadAliasStore`. */
  loadDecisionLookup(): Promise<DecisionLookup>;
  /** User preferences (e.g. `detailsInMemo`). Optional; defaults to `DEFAULT_PREFERENCES`. */
  loadPreferences?(): Promise<UserPreferences>;
  /**
   * Each login's last recorded attempt (`loadLoginOutcomes` over `spec.timingsDir`), for the
   * rejected-sign-in retry guard (DECISIONS #96). A rejection is no history, never a setup failure.
   */
  loadLoginOutcomes(): Promise<Map<string, SpanOutcome>>;
  /** Persist a session; matches `writeSyncSession`'s own signature so the shell can pass it straight through. */
  writeSession(session: SyncSession, sessionsDir?: string): Promise<string>;
  /** Load and verify the partial session a retry completes. */
  loadPriorSession?: (
    accountId: string,
    priorSessionId: string | undefined,
    expectedMissingWindows: readonly DateWindow[] | undefined,
    sessionsDir?: string
  ) => Promise<PriorSessionResult>;
  /** Server-side diagnostic sink (stderr in the real worker) — the fetch-window summary log and unresolved-transfer-target notices. Never carries the NDJSON event stream. */
  logDiag(line: string): void;
  /**
   * The worker's records in the app's log (`workerRecordLine` on stderr in the real worker,
   * DECISIONS #173): an error with its stack, a count, an id, never a row. Absent → none.
   */
  log?: WorkerLog;
  /** What a session file is stamped with, so it can be traced back to this run in the log. */
  origin?: SessionOrigin;
  sleep(ms: number): Promise<void>;
  /** Called ONCE per run — preserves the script's "one clock for the whole run" semantics. */
  now(): number;
  /** Polled before each account AND again after the stagger sleep (the real worker backs this with its signal guards, `worker-lifecycle.ts`). */
  isCancelled(): boolean;
  /** Test seam; defaults to the real `runAccountSync`. */
  runAccount?: typeof runAccountSync;
  /**
   * Records the run's timings (`sync-timings.ts`): the job, setup and each setup step, every
   * pause, each account and its steps, each login split by the scraper's progress events. When
   * set, an account's terminal event also carries its `durationMs`. Absent → `NO_TIMING`, which
   * records nothing (the scraper still gets its progress callback; nothing listens).
   */
  timer?: TimingRecorder;
  /**
   * Stores one account's check (`writeReconcileCheck` in the real worker). Required by a
   * `kind: 'check'` job, which fails whole without it; a sync saves one beside each session when
   * this and `JobSpec.checksDir` are set.
   */
  writeCheck?(check: ReconcileCheck, checksDir: string): Promise<void>;
}

/**
 * The worker's orchestrator: load rules → build once-per-run YNAB context (its reads all at
 * once) → sync every bank at once, one lane per bank, each lane's accounts one after another
 * (cancellable, same-bank staggered; DECISIONS #102) → `all-done`. Extracted from
 * `scripts/sync-cli.ts`'s `main()` tail (formerly its lines ~146-274) — see that file's
 * history for the original.
 *
 * Four distinct failure-handling layers:
 *   - `loadProviderRules`/`loadCategoryRules` reject with a `ConfigFileError` → ONE
 *     `job-error` event (type `config`) and `runSyncJob` resolves, no account run
 *     (DECISIONS #122); any other rejection → `runSyncJob` itself REJECTS, with NO
 *     events emitted. Fail-loud either way: a broken rules file must stop the whole
 *     run before any account is touched, not degrade silently.
 *   - Anything in the YNAB-context block (history/categories/payees/aliases/
 *     decisions/existing-refs/accounts) throws → caught, folded into
 *     `buildSetupFailureEvents` (one `account-error` per account + `all-done`),
 *     and `runSyncJob` resolves normally. No account is run.
 *   - Per-provider rule-target validation: precomputed once, before the
 *     account loop, from `providerRules` + `transferTargets` — never calls
 *     `runAccount`. An unresolved target fails (type `config`) only the accounts of the
 *     provider that references it (looked up per account in the loop, via
 *     `failureByProvider`); a target referenced by a provider that isn't in
 *     this job at all is not a failure at all — just one `logDiag` line.
 *   - Once accounts are syncing, a per-account `runAccount` call is wrapped in
 *     its own try/catch (a last-resort net around `runAccountSync`'s own
 *     per-account isolation — see that function's header): a rejection there
 *     emits a redacted `account-error` for just that account and its lane
 *     continues to the next one, so one account's failure never stops the
 *     rest or suppresses `all-done`. A throw outside any account (a broken
 *     pause) stops only its lane; the others run to their end, and then the
 *     job rejects, with no `all-done`.
 */
export async function runSyncJob(
  spec: JobSpec,
  deps: SyncJobDeps,
  emit: (e: SyncEvent) => void
): Promise<void> {
  const job = (deps.timer ?? NO_TIMING).start('job');
  try {
    if (spec.kind === 'check') {
      await runCheckBody(spec, deps, emit, job, {
        runInLanes,
        loginKeyOf,
        rowClassifier,
        loadLoginHistory,
        logSetupFailure,
        logAccountFailure,
      });
    } else await runJobBody(spec, deps, emit, job);
  } finally {
    job.end();
  }
}

async function runJobBody(
  spec: JobSpec,
  deps: SyncJobDeps,
  emit: (e: SyncEvent) => void,
  job: SpanHandle
): Promise<void> {
  const setup = job.child('setup');
  // Provider rules and category-convention rules load ONCE, BEFORE any account is synced, and
  // a rules file the app cannot use FAILS the whole run: one `job-error` (type `config`, the
  // loader's message, which names the file, the place and the fix, never a value), no account
  // touched, and the worker ends normally (DECISIONS #122; until then it rejected here and the
  // screen only saw a worker crash). Never catch-and-continue: silently-disabled rules are
  // exactly the failure mode the engines' validation exists to prevent. Anything that is not a
  // `ConfigFileError` (a bug) still rejects. A MISSING live file means no rules (the committed
  // examples are templates, never read: DECISIONS #92), so say it once: an empty rule set looks
  // exactly like rules that never match. The dashboard shows the same state.
  let providerRules: ProviderRules;
  let categoryRules: CategoryRules;
  try {
    [providerRules, categoryRules] = await timed(
      setup,
      'setup.rules',
      async (): Promise<[ProviderRules, CategoryRules]> => [
        await deps.loadProviderRules(),
        await deps.loadCategoryRules(),
      ]
    );
  } catch (err) {
    setup.end({ outcome: 'error' });
    if (!isConfigFileError(err)) throw err;
    logSetupFailure(deps.log, 'rules', err);
    emit(jobErrorEvent('config', redact(err.message)));
    return;
  }
  if (Object.keys(providerRules.providers).length === 0) {
    deps.logDiag(
      'provider-rules: no rules (config/provider-rules.json is missing or empty), so no row is ' +
        'classified as a transfer, skip or category rule; copy config/provider-rules.example.json to start one.'
    );
  }
  if (categoryRules.rules.length === 0) {
    deps.logDiag(
      'category-rules: no conventions (config/category-rules.json is missing or empty); copy ' +
        'config/category-rules.example.json to start one.'
    );
  }

  // ---- once-per-run YNAB context (history → payee map, categories, payees) ----
  let payeeCategoryMap: Map<string, PayeeCategoryMapping>;
  let categories: SyncSessionCategory[];
  let existingPayees: string[];
  let payeeAliases: Map<string, string>;
  let decisions: DecisionLookup;
  let splitShapes: Map<string, SplitShape>;
  let transferTargets: TargetIndex;
  let budgetAccounts: YnabAccountRaw[];
  let preferences: UserPreferences = { detailsInMemo: false };
  // Names of CLOSED (not deleted) accounts — only to word the fail-loud message below.
  // Each login's last attempt, for the rejected-sign-in retry (DECISIONS #96). Never a setup
  // failure: no history only means no retry. A copy: this job's attempts update it.
  const loginOutcomes = await loadLoginHistory(setup, deps);
  try {
    // The reads are independent, so they all start at once and setup costs the slowest, the
    // budget's history (DECISIONS #102). They start in this order, which is the order the
    // timing report lists them in; the first to fail is the setup failure below.
    const [historyResp, categoryResp, payeeResp, aliasStore, decisionLookup, accountResp] =
      await Promise.all([
        timed(setup, 'setup.ynab.history', () =>
          deps.ynab.getTransactions(spec.budgetId, { sinceDate: spec.historySinceDate })
        ),
        timed(setup, 'setup.ynab.categories', () => deps.ynab.getCategories(spec.budgetId)),
        timed(setup, 'setup.ynab.payees', () => deps.ynab.getPayees(spec.budgetId)),
        timed(setup, 'setup.aliases', () => deps.loadAliasStore()),
        timed(setup, 'setup.decisions', () => deps.loadDecisionLookup()),
        // Accounts fetched ONCE: name → {accountId, transferPayeeId}, so rule-driven
        // transfer directives can resolve their target-account NAMES to ids.
        timed(setup, 'setup.ynab.accounts', () => deps.ynab.getAccounts(spec.budgetId)),
      ]);
    preferences = deps.loadPreferences ? await deps.loadPreferences() : { detailsInMemo: false };
    // Same mapped history array feeds BOTH maps — buildSplitShapeMap reads
    // `subtransactions`, which was already present on every history row and simply being
    // thrown away, so learning split shapes from it costs zero extra API calls.
    const history = mapYnabTransactions(historyResp.transactions);
    payeeCategoryMap = buildPayeeCategoryMap(history);
    splitShapes = buildSplitShapeMap(history);
    categories = mapCategories(categoryResp.category_groups);
    existingPayees = mapPayees(payeeResp.payees);
    payeeAliases = buildAliasLookup(aliasStore);
    decisions = decisionLookup;
    budgetAccounts = accountResp.accounts;
    transferTargets = indexAccounts(budgetAccounts);
  } catch (err) {
    setup.end({ outcome: 'error' });
    logSetupFailure(deps.log, 'ynab', err);
    // Setup failed (e.g. YNAB token) — fail every account with a safe message, then finish.
    const message = redact(err instanceof Error ? err.message : String(err));
    for (const event of buildSetupFailureEvents(
      spec.accounts.map((acct) => acct.ynabAccountId),
      message
    )) {
      emit(event);
    }
    return;
  }
  setup.end({ outcome: 'ok' });

  // ---- fail-loud rule-target validation, per provider (before any account syncs) ----
  // Every transfer-target NAME a provider's rules can emit must resolve against the budget's
  // open accounts; a miss used to degrade the row silently at classification time (a stderr
  // diagnostic on a detached worker = invisible), which is how a budget-side rename disabled
  // the card-payment rules for months. The failure is SCOPED: only the accounts of
  // a provider WITH an unresolved target fail (the others in the job still sync), and a
  // provider that is not in this job at all gets a diagnostic — an Isracard sync has no
  // business failing on a Hapoalim rename. A live rules file carries every provider's
  // budget-specific names, so this scoping keeps one stale provider from blocking the rest.
  const providersInJob = new Set(spec.accounts.map((acct) => acct.provider));
  // Names meet the budget only through `lookupTarget` (whitespace/NFC tolerant).
  const isClosed = (ref: TransferTargetRef): boolean => {
    const found = lookupTarget(ref.targetAccount, transferTargets);
    return found.status === 'missing' && found.closed;
  };
  const isAmbiguous = (ref: TransferTargetRef): boolean =>
    lookupTarget(ref.targetAccount, transferTargets).status === 'ambiguous';
  const describeRef = (ref: TransferTargetRef): string =>
    `${ref.provider} ${ref.group} → "${ref.targetAccount}"` +
    (isClosed(ref) ? ' (closed in YNAB)' : '') +
    (isAmbiguous(ref) ? ' (ambiguous: more than one open YNAB account has this name)' : '');
  // The advice follows the targets' state: a MISSING name wants a fix or a rename, while a
  // CLOSED account wants its rule removed/retargeted (renaming it would not help).
  const adviceFor = (refs: TransferTargetRef[]): string => {
    const where = 'config/provider-rules.json';
    const fixName = `Fix the name in ${where}, or rename the account in YNAB.`;
    if (refs.some(isAmbiguous)) {
      return `${fixName} A target marked (ambiguous) matches several open accounts that differ only in whitespace: rename one in YNAB so the names differ.`;
    }
    if (!refs.some(isClosed)) return fixName;
    if (refs.every(isClosed))
      return `Remove or retarget the rule in ${where}, or reopen the account in YNAB.`;
    return `${fixName} A target marked (closed in YNAB) needs its rule removed or retargeted instead, or the account reopened.`;
  };
  const unresolvedByProvider = new Map<string, TransferTargetRef[]>();
  for (const ref of collectTransferTargetRefs(providerRules)) {
    if (lookupTarget(ref.targetAccount, transferTargets).status === 'resolved') continue;
    const refs = unresolvedByProvider.get(ref.provider) ?? [];
    refs.push(ref);
    unresolvedByProvider.set(ref.provider, refs);
  }
  const outOfJob: string[] = [];
  const failureByProvider = new Map<string, string>();
  for (const [provider, refs] of unresolvedByProvider) {
    if (!providersInJob.has(provider)) {
      outOfJob.push(...refs.map(describeRef));
      continue;
    }
    failureByProvider.set(
      provider,
      redact(
        `provider-rules: transfer target account(s) not found among open YNAB accounts: ${refs.map(describeRef).join('; ')}. ` +
          adviceFor(refs)
      )
    );
  }
  if (outOfJob.length > 0) {
    deps.logDiag(
      redact(
        `provider-rules: transfer target account(s) not found among open YNAB accounts for provider(s) not in this job: ` +
          `${outOfJob.join('; ')}. Those providers' syncs will fail loud until the names are fixed.`
      )
    );
  }

  // ---- every bank at once: one lane per bank, its accounts one after another ----
  const now = deps.now(); // one clock for the whole run
  const runAccount = deps.runAccount ?? runAccountSync;
  await runInLanes(
    spec,
    deps,
    emit,
    job,
    async (acct, ctx) => {
      // The balance check comes from the sync's own sign-in (`captureForCheck`). With nowhere to
      // store one, the account is fetched as a sync alone fetches it.
      const { checksDir } = spec;
      // A retry of missing dates fetches only some windows, so its capture has holes: no check.
      const saving =
        checksDir !== undefined && deps.writeCheck !== undefined && !acct.windows?.length
          ? {
              checksDir,
              capture: captureForCheck({
                acct,
                now,
                ynabClearedMilli: budgetAccounts.find((a) => a.id === acct.ynabAccountId)
                  ?.cleared_balance,
                fetchWindow: (...args) => ctx.fetchWindow(...args),
                classify: rowClassifier(deps, providerRules, transferTargets),
                ...(deps.log ? { log: deps.log } : {}),
              }),
            }
          : undefined;
      const accountDeps: AccountSyncDeps = {
        fetchWindow: async (input, start, end) =>
          saving
            ? saving.capture.fetchWindow(input, start, end)
            : (await ctx.fetchWindow(input, start, end)).rows,
        ...(ctx.betweenWindows ? { betweenWindows: ctx.betweenWindows } : {}),
        mayTryNextWindow: ctx.mayTryNextWindow,
        isCancelled: () => deps.isCancelled(),
        getYnabTransactions: async (input, sinceDate) =>
          mapYnabTransactions(
            (
              await deps.ynab.getTransactions(spec.budgetId, {
                accountId: input.ynabAccountId,
                sinceDate,
              })
            ).transactions
          ),
        payeeCategoryMap,
        categories,
        existingPayees,
        payeeAliases,
        categoryRules,
        splitShapes,
        decisions,
        budgetId: spec.budgetId,
        writeSession: (session) => deps.writeSession(session, spec.sessionsDir),
        ...(deps.loadPriorSession
          ? {
              loadPriorSession: (
                id: string,
                priorSessionId: string | undefined,
                expectedMissingWindows: readonly DateWindow[] | undefined
              ) =>
                deps.loadPriorSession
                  ? deps.loadPriorSession(
                      id,
                      priorSessionId,
                      expectedMissingWindows,
                      spec.sessionsDir
                    )
                  : Promise.resolve({ status: 'none' as const }),
            }
          : {}),
        // Diagnostic only → the injected sink (stderr in the real worker), so it
        // never corrupts the NDJSON event stream on stdout.
        logWindow: (line) => deps.logDiag(line),
        // Provider-rules classifier: classify against the merged config, then
        // resolve transfer-target names → ids. An unresolvable target degrades to
        // a regular review row (never guessed) and is reported via `logDiag`.
        classifyRows: rowClassifier(deps, providerRules, transferTargets),
        now,
        span: ctx.accountSpan,
        ...(deps.log ? { log: deps.log } : {}),
        ...(deps.origin ? { origin: deps.origin } : {}),
        ...(preferences.detailsInMemo ? { includeDetailsInMemo: true } : {}),
      };
      const { sessionId, error, missingWindows } = await runAccount(
        acct,
        accountDeps,
        ctx.accountEmit
      );
      // Only beside a complete session: a failed, partly synced, cancelled or empty-range account keeps its earlier check.
      if (saving && sessionId !== undefined && !error && !missingWindows?.length) {
        await saveSyncedCheck(deps, acct, saving.capture, saving.checksDir, sessionId);
      }
    },
    {
      loginOutcomes,
      // A config fix: the rule's target name in config/provider-rules.json (DECISIONS #122).
      // Never marks the bank seen — a target-failed account never talks to the bank, so it
      // must not trigger the next account's stagger sleep either (pinned: sleepCalls === []).
      preflight: (acct) => {
        const targetFailure = failureByProvider.get(acct.provider);
        if (targetFailure === undefined) return false;
        emit({
          v: 1,
          accountId: acct.ynabAccountId,
          type: 'account-error',
          errorType: 'config',
          message: targetFailure,
        });
        return true;
      },
    }
  );

  emit({ v: 1, accountId: '', type: 'all-done' });
}

/**
 * Store the check a sync captured, with the id of the session it wrote. The account is already done and reported, so a check that
 * cannot be made, built or written is logged and changes nothing else; the earlier one stays.
 */
async function saveSyncedCheck(
  deps: SyncJobDeps,
  acct: AccountSyncInput,
  capture: CheckCapture,
  checksDir: string,
  sessionId: string
): Promise<void> {
  try {
    const check = capture.check();
    if (check) {
      await deps.writeCheck?.({ ...check, sessionId }, checksDir);
      return;
    }
    (deps.log ?? NO_WORKER_LOG)('worker.check_not_saved', {
      msg: `[sync] ${acct.provider}/${acct.ynabAccountId}: no balance check could be made`,
      provider: acct.provider,
      accountId: acct.ynabAccountId,
      code: 'CHECK_NOT_SAVED',
    });
  } catch (error) {
    (deps.log ?? NO_WORKER_LOG)('worker.check_not_saved', {
      msg: `[sync] ${acct.provider}/${acct.ynabAccountId}: its balance check was not saved`,
      provider: acct.provider,
      accountId: acct.ynabAccountId,
      error,
      code: 'CHECK_NOT_SAVED',
    });
  }
}

/** Log why a job ended before any sign-in, with the error the accounts' message is made from. */
export function logSetupFailure(
  log: WorkerLog = NO_WORKER_LOG,
  stage: 'rules' | 'ynab',
  error: unknown
): void {
  log('worker.setup_failed', {
    msg: `[sync] the job could not be prepared (${stage}), so nothing was signed in to`,
    error,
    code: 'WORKER_SETUP_FAILED',
    attrs: { stage },
  });
}

/**
 * Each login's last attempt, as a copy this job may update. A history that cannot be read is no
 * history, which only means that a rejected sign-in is not repeated: it is logged, never a failure.
 */
export async function loadLoginHistory(
  setup: SpanHandle,
  deps: Pick<SyncJobDeps, 'loadLoginOutcomes' | 'log'>
): Promise<Map<string, SpanOutcome>> {
  return timed(setup, 'setup.loginHistory', async () => {
    try {
      return new Map(await deps.loadLoginOutcomes());
    } catch (error) {
      (deps.log ?? NO_WORKER_LOG)('worker.history_unreadable', {
        msg: '[sync] the record of earlier sign-ins could not be read',
        error,
        code: 'LOGIN_HISTORY_UNREADABLE',
      });
      return new Map<string, SpanOutcome>();
    }
  });
}

/** Log an account that failed, with the thrown error beside the message the screen shows. */
export function logAccountFailure(
  log: WorkerLog = NO_WORKER_LOG,
  acct: AccountSyncInput,
  error: unknown,
  errorType: SyncErrorType
): void {
  log('worker.account_failed', {
    msg: `[sync] ${acct.provider}/${acct.ynabAccountId}: failed (${errorType})`,
    provider: acct.provider,
    accountId: acct.ynabAccountId,
    error,
    code: 'ACCOUNT_FAILED',
    attrs: { errorType },
  });
}

/**
 * The provider-rules classifier a job builds once: classify against the merged config, then
 * resolve transfer-target names → ids. An unresolvable target degrades to a regular row (never
 * guessed) and is reported through `logDiag`, redacted. A sync and a check job both use it.
 */
export function rowClassifier(
  deps: Pick<SyncJobDeps, 'logDiag'>,
  providerRules: ProviderRules,
  transferTargets: TargetIndex
): (provider: string, rows: ProviderTransaction[]) => ResolvedRowDirective[] {
  return (provider, rows) =>
    resolveDirectives(
      classifyProviderRows(provider, rows, providerRules),
      transferTargets,
      (name) =>
        deps.logDiag(
          redact(
            `provider-rules: transfer target "${name}" not found in budget — leaving row for manual review`
          )
        )
    );
}

/** What `runInLanes` hands one account: its fetch, its pauses, its span and its events. */
export interface LaneContext {
  /** One window of this account: reuses its login's sign-in when the job already made one. */
  fetchWindow(
    input: AccountSyncInput,
    start: string,
    end: string,
    options?: FetchOptions
  ): Promise<ScrapedWindow>;
  /** Pause before a further window of this account; absent when it shares its login's sign-ins. */
  betweenWindows?: () => Promise<void>;
  /** After a failed window: whether this account's login may be tried for the next one. */
  mayTryNextWindow: () => boolean;
  accountSpan: SpanHandle;
  /** Emits an account's event; a terminal one closes the span and carries its duration. */
  accountEmit: (e: SyncEvent) => void;
}

/**
 * Every bank at once: one lane per bank, its accounts one after another, with the same-bank
 * pause, the shared sign-ins, the cancel checks and each account's span. What an account does
 * with its fetches is `perAccount`; a sync job and a check job both run through here, so the
 * lane rules (DECISIONS #99, #102, #103) are one piece of code. `preflight` runs first for each
 * account and returns true when it already ended that account (an error emitted, no sign-in).
 * Throws after every lane has ended when a lane broke; the caller emits `all-done` after it.
 */
export async function runInLanes(
  spec: JobSpec,
  deps: SyncJobDeps,
  emit: (e: SyncEvent) => void,
  job: SpanHandle,
  perAccount: (acct: AccountSyncInput, ctx: LaneContext) => Promise<void>,
  opts: {
    loginOutcomes: Map<string, SpanOutcome>;
    preflight?: (acct: AccountSyncInput) => boolean;
  }
): Promise<void> {
  const { loginOutcomes } = opts;
  const signIns = sharedSignIns();
  const seenLogins = new Set<string>();
  const failingLogins = new Set<string>();
  // "Seen" rather than "previous": staggering must key off whether THIS bank has already run
  // anywhere earlier in its lane, not off the immediately preceding account. Isracard's
  // anti-automation block is IP-level and lasts DAYS, so under-staggering there is not a
  // cosmetic ordering nit. Each lane reads and writes only its own bank's entry.
  const seenBanks = new Set<string>();
  // One `cancelled` event for the job, from whichever lane notices the cancel first: the
  // reducer folds it through every account still running (`applyEvent`).
  let cancelSent = false;
  const stopForCancel = (accountId: string): void => {
    if (cancelSent) return;
    cancelSent = true;
    emit({ v: 1, accountId, type: 'cancelled' });
  };

  /** One account, inside its bank's lane. Returns false when a cancel stops the lane. */
  const runInLane = async (acct: AccountSyncInput): Promise<boolean> => {
    if (deps.isCancelled()) {
      stopForCancel(acct.ynabAccountId);
      return false;
    }
    const bank = bankOf(acct.provider);
    if (opts.preflight?.(acct)) return true;
    // A later account on a login the job already signed in to reuses those sign-ins: no pause.
    const loginKey = loginKeyOf(acct.provider, acct.itemName);
    const sharesSignIn = loginKey !== undefined && seenLogins.has(loginKey);
    if (!sharesSignIn && seenBanks.has(bank) && spec.staggerMs > 0) {
      // Say so first: the account has not started, and /sync would otherwise show it "Queued"
      // with nothing else moving while every bank pauses at once (DECISIONS #103).
      emit({ v: 1, accountId: acct.ynabAccountId, type: 'waiting', waitMs: spec.staggerMs });
      await sameBankPause(job, { provider: acct.provider }, spec.staggerMs, (ms) => deps.sleep(ms));
      // The stagger is the longest idle stretch in a run; a cancel-aware sleep returns
      // early, and this is where it must be noticed — before the next account starts.
      if (deps.isCancelled()) {
        stopForCancel(acct.ynabAccountId);
        return false;
      }
    }

    const login = loginNameOf(acct);
    const accountSpan = job.child('account', {
      provider: acct.provider,
      ...(login !== undefined ? { login } : {}),
      accountId: acct.ynabAccountId,
      accountName: acct.ynabAccountName,
    });
    // An account's terminal event closes its span and, in a timed run, carries its duration.
    const accountEmit = (e: SyncEvent): void => {
      const terminal = e.type === 'account-done' || e.type === 'account-error';
      if (!terminal) {
        emit(e);
        return;
      }
      accountSpan.end({ outcome: e.type === 'account-done' ? 'ok' : 'error' });
      const durationMs = accountSpan.elapsedMs();
      emit(durationMs !== undefined ? { ...e, durationMs } : e);
    };

    // Windows of one account are same-provider logins too: stagger them like accounts,
    // and stop at the pause if a cancel landed during it (the sleep is cancel-aware).
    const pauseBeforeSignIn = async (): Promise<void> => {
      await sameBankPause(accountSpan, { provider: acct.provider }, spec.staggerMs, (ms) =>
        deps.sleep(ms)
      );
      if (deps.isCancelled()) throw new Error('Cancelled before this account finished');
    };

    const ctx: LaneContext = {
      fetchWindow: async (input, start, end, options) => {
        const shared = signIns.resultFor(input, start, end, options);
        if (shared) {
          deps.logDiag(
            `[${spec.kind === 'check' ? 'check' : 'sync'}] ${input.provider}/${input.ynabAccountId}: reusing the "${loginNameOf(input)}" ` +
              `sign-in for ${start}..${end}`
          );
          return scrapedWindow(
            input,
            await shared,
            { start, end },
            deps.log ?? NO_WORKER_LOG,
            options
          );
        }
        // Every account on a login has the same windows, so a later one signs in only for a
        // window the first never reached, and pauses first like any repeat sign-in.
        if (sharesSignIn) await pauseBeforeSignIn();
        return fetchWindowWithRetry(
          input,
          start,
          end,
          {
            scraper: signIns.recording(deps.scraperFor(input.provider)),
            span: accountSpan,
            loginOutcomes,
            failingLogins,
            staggerMs: spec.staggerMs,
            signInWait: {
              onWaiting: () =>
                accountEmit({
                  v: 1,
                  accountId: input.ynabAccountId,
                  type: 'sign-in-waiting',
                  signInWaiting: true,
                }),
              onSettled: () =>
                accountEmit({
                  v: 1,
                  accountId: input.ynabAccountId,
                  type: 'sign-in-waiting',
                  signInWaiting: false,
                }),
            },
          },
          deps,
          options
        );
      },
      ...(sharesSignIn ? {} : { betweenWindows: pauseBeforeSignIn }),
      mayTryNextWindow: () => login === undefined || !failingLogins.has(login),
      accountSpan,
      accountEmit,
    };

    try {
      await accountSpan.run(() => perAccount(acct, ctx));
    } catch (err) {
      // Last-resort net: `runAccountSync` isolates its OWN body (per-account failure
      // isolation lives there — see its module header), so this only fires on a bug in the
      // wiring around it (or a non-conforming injected `runAccount`, e.g. in a test). Without
      // it, that failure would kill the whole worker: no `account-error` for this account, the
      // remaining accounts never run, and `all-done` never fires. Redacted explicitly (not
      // relying on the caller's `emit` being `makeEmitter`-wrapped) so a secret-bearing message
      // never reaches this event either way.
      logAccountFailure(deps.log, acct, err, 'unknown');
      const message = redact(err instanceof Error ? err.message : String(err));
      accountEmit({
        v: 1,
        accountId: acct.ynabAccountId,
        type: 'account-error',
        errorType: 'unknown',
        message,
      });
    }
    accountSpan.end();
    seenBanks.add(bank);
    if (loginKey !== undefined) seenLogins.add(loginKey);
    return true;
  };

  // Lanes in first-appearance order, so the interactive banks the job lists first
  // (`orderAccountsForSync`) open their windows first.
  const lanes = new Map<string, AccountSyncInput[]>();
  for (const acct of spec.accounts) {
    const bank = bankOf(acct.provider);
    lanes.set(bank, [...(lanes.get(bank) ?? []), acct]);
  }
  const runLane = async (accounts: AccountSyncInput[]): Promise<void> => {
    for (const acct of accounts) {
      if (!(await runInLane(acct))) return;
    }
  };
  // Every lane runs to its end even when another breaks, so one bank's bug never strands a
  // sign-in in progress at another. A broken lane (a throw outside any account) still fails the
  // job afterwards, with no `all-done`, as one did before the lanes.
  const settled = await Promise.allSettled([...lanes.values()].map(runLane));
  const broken = settled.flatMap((s, i) =>
    s.status === 'rejected' ? [{ bank: [...lanes.keys()][i], reason: s.reason as unknown }] : []
  );
  // The job rejects with the first one, so each is logged here.
  for (const { bank, reason } of broken) {
    (deps.log ?? NO_WORKER_LOG)('worker.lane_failed', {
      msg: `[sync] ${bank}: its remaining accounts did not run`,
      provider: bank,
      error: reason,
      code: 'WORKER_LANE_FAILED',
    });
  }
  const first = broken[0];
  if (first) throw first.reason;
}
