/**
 * The frozen wire contract for the real bank-sync pipeline.
 *
 * Two shapes flow end to end:
 *   web/src/lib/sync-jobs.ts builds a `JobSpec` (NOT SAFE — carries raw credential
 *   values) and writes it to the spawned CLI's STDIN (one JSON blob, read once) →
 *   `scripts/sync-cli.ts` parses it, then emits NDJSON `SyncEvent`s on STDOUT (one
 *   event per line, SAFE — redacted) → the `/api/sync` route folds those into a
 *   `JobState` → `/api/sync/status` returns `JobState` → the real `SyncRunner` maps
 *   it to a snapshot.
 *
 * Shared types plus a few pure, dependency-free runtime helpers
 * (`collectJobSecretValues`, `INTERACTIVE_PROVIDERS`, `HEADLESS_PROVIDERS`,
 * `classifyScraperError`, `buildSetupFailureEvents`, `isWorkerChildReport`).
 * No fs / fetch / framework — `AccountSyncInput` is pulled in via `import type`
 * only, so it stays erased at runtime and this module keeps zero runtime
 * imports — so every layer — the server CLI, the Next route, and the client
 * runner — can import it without bundling concerns.
 *
 * `SyncEvent` messages on the STDOUT channel are SAFE: the CLI redacts secrets
 * (`op://…`, tokens) before anything is emitted. Never put a raw error or credential
 * reference on a `message`. `JobSpec` on the STDIN channel is the opposite — NOT
 * SAFE, carries raw secret values (see `JobCredentials`/`JobSpec` below) — never log,
 * emit, or otherwise surface it directly.
 */

import type { AccountSyncInput } from './run-account-sync.js';
import type { SpanOutcome } from './sync-timings.js';
import { ISRACARD_FAMILY, type DateWindow } from './sync-windows.js';

/** The visible per-account pipeline steps, in order (mirrors web SYNC_STEPS keys). */
export type SyncStepKey = 'connect' | 'fetch' | 'match' | 'categorize';

/** Classified, client-safe failure reasons. */
export type SyncErrorType =
  | 'requires2FA' // legacy/wire-compat: no longer thrown by the pipeline (Hapoalim runs in-app with a visible browser)
  | 'auth' // bad/expired credentials
  | 'blocked' // anti-automation / rate-limit (e.g. Isracard 429 IP-block)
  | 'network' // transport/timeout
  | 'tokenExpired' // OneZero long-term token invalid/expired — recoverable in-app via the OTP refresh dialog
  // A live config file, or a mapping in it, needs a fix before a sync can work. Set only by the
  // app's own producers, never by `classifyScraperError` from a bank's text (DECISIONS #122).
  | 'config'
  // A retry whose partly synced session is no longer the one to complete: the same request is
  // refused every time.
  | 'stale'
  | 'unknown';

/**
 * The failures with no Retry button on the sync screen (DECISIONS #154): a block, whose only fix
 * is waiting and whose every new sign-in feeds the bank's bot score; a configuration error, which
 * fails the same way until the file is fixed; an expired OneZero token, which has its own
 * Refresh token → Sync again flow; and a retry that is out of date (DECISIONS #1088).
 */
const NO_MANUAL_RETRY: ReadonlySet<SyncErrorType> = new Set([
  'blocked',
  'config',
  'tokenExpired',
  'stale',
]);

/**
 * Whether the sync screen offers a person a Retry for an account that failed this way. A person
 * starts it, one sign-in per click; it is never an automatic retry (see `shouldRetrySignIn`).
 */
export function offersManualRetry(type: SyncErrorType | undefined): boolean {
  return type === undefined || !NO_MANUAL_RETRY.has(type);
}

/** One NDJSON line emitted by the CLI on stdout (and the unit of progress). */
export interface SyncEvent {
  v: 1;
  /** ynabAccountId this event is about (`''` for a job-wide event: `all-done`, `job-error`). */
  accountId: string;
  type:
    | 'phase'
    | 'counts'
    | 'session'
    | 'account-error'
    | 'account-done'
    | 'all-done'
    | 'cancelled'
    | 'waiting'
    | 'sign-in-waiting'
    // The whole job failed before any account ran (e.g. a rules file it cannot use): carries
    // `errorType` + `message`, and nothing follows it (DECISIONS #122).
    | 'job-error';
  /** Active step (for `phase` events). */
  phase?: SyncStepKey;
  /** Cumulative transactions fetched so far (fetch progress / final counts). */
  fetched?: number;
  /** Match results (on `counts` / `account-done`). */
  matched?: number;
  neu?: number;
  pending?: number;
  /** Written session id (on `session` / `account-done`). */
  sessionId?: string;
  /** Failure classification + safe message (on `account-error` and `job-error`). */
  errorType?: SyncErrorType;
  message?: string;
  /** How long this account took, ms (on `account-done` / `account-error`, when the worker times the run). */
  durationMs?: number;
  /**
   * How long this account waits, ms, before its sign-in (on `waiting`): its bank's pause between
   * two sign-ins, while the other banks keep syncing (DECISIONS #102, #103).
   */
  waitMs?: number;
  /** Date windows that failed when other windows of this account succeeded (partly synced). */
  missingWindows?: DateWindow[];
  /** On `sign-in-waiting`: `true` (or omitted) when waiting, `false` once the sign-in settles. */
  signInWaiting?: boolean;
}

/**
 * The worker's other stdout line: a report about a process it spawned (`reportSpawnedChildren`,
 * worker-lifecycle.ts), in practice Puppeteer's Chromium. Not progress, so not a `SyncEvent`: the
 * server keeps the pid and never folds the line into `JobState` (sync-jobs.ts rule 11,
 * DECISIONS #84).
 */
export interface WorkerChildReport {
  v: 1;
  type: 'child-spawned' | 'child-exited';
  pid: number;
}

/** True for a parsed stdout line that is a child report. Its `pid` is still unchecked input. */
export function isWorkerChildReport(
  value: unknown
): value is Omit<WorkerChildReport, 'pid'> & { pid: unknown } {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return type === 'child-spawned' || type === 'child-exited';
}

/** Per-account phase as tracked server-side / surfaced to the UI. */
export type AccountPhase = 'queued' | 'waiting' | SyncStepKey | 'done' | 'error';

/** Server-side per-account progress, folded from `SyncEvent`s. */
export interface AccountProgress {
  accountId: string;
  /**
   * The account's name and raw config provider string (e.g. "oneZero", "visaCal"), from
   * `config/accounts.json`. Both ABSENT for a requested account the file does not contain: such
   * an account is in the job already failed (`config`), and the job never invents a name or a
   * provider for it (DECISIONS #122). `/sync` takes names and providers from its own plan.
   */
  name?: string;
  provider?: string;
  phase: AccountPhase;
  fetched: number;
  matched?: number;
  neu?: number;
  pending?: number;
  sessionId?: string;
  error?: { type: SyncErrorType; message: string };
  /** How long the account took, ms, once it finished (from the worker's timings). */
  durationMs?: number;
  /** While `waiting`: how long its bank's pause is, ms. */
  waitMs?: number;
  /** While `waiting`: the server clock (ms) when the pause ends, stamped on receipt (DECISIONS #105). */
  waitUntil?: number;
  /** Date windows that failed when other windows of this account succeeded (partly synced). */
  missingWindows?: DateWindow[];
  /** What a retry of missing dates asked for, so a screen that re-attaches can ask it again. */
  retry?: { windows: DateWindow[]; priorSessionId?: string };
  /** True while an interactive sign-in has been waiting past the threshold without LOGIN_SUCCESS. */
  signInWaiting?: boolean;
}

/** The full job snapshot returned by `GET /api/sync/status`. */
export interface JobState {
  jobId: string;
  /** What the job does; absent means a sync. */
  kind?: 'sync' | 'check';
  /** Lookback window in months for a sync job (omitted for a check). */
  months?: number;
  status: 'running' | 'done' | 'cancelled' | 'error';
  accounts: AccountProgress[];
  /**
   * Why the whole job failed before any account ran: a config file the app cannot use, or
   * credentials that are not loaded. Such a job may have NO accounts (the failure came before
   * they were resolved): `/sync` paints every planned row from this, so a planned account is
   * never left "queued" (DECISIONS #122). Set only by a `job-error` event.
   */
  error?: { type: SyncErrorType; message: string };
  /** Server clock (ms) when the job was requested, and when it left `running`. */
  startedAt?: number;
  finishedAt?: number;
  /**
   * The log file the server is writing, relative to the project root, present only while it
   * really writes one (DECISIONS #125). The sync screen names it after a failure the server
   * reported, never on a guess.
   */
  logFile?: string;
}

/**
 * The credential payload delivered to the sync-cli worker on stdin, alongside
 * the rest of the JobSpec (`web/src/lib/sync-jobs.ts`'s `buildJobCredentials`
 * builds it; `scripts/sync-cli.ts`'s `JobSpec.credentials` carries it). This
 * type holds RAW secret values — never log, emit, or otherwise surface a
 * `JobCredentials` value directly; only ever touch it via
 * `collectJobSecretValues` → `redact.ts`'s `registerSecretValues`.
 */
export interface JobCredentials {
  ynabAccessToken: string;
  /** `{itemName: {field: value}}`, filtered to only the items a job's accounts need. */
  banks: Record<string, Record<string, string>>;
}

/**
 * Flatten every raw secret value out of a `JobCredentials` payload (the YNAB
 * token + every bank credential field) for registering with `redact.ts`'s
 * `registerSecretValues`. Call this BEFORE anything else can log or emit text
 * derived from user/provider input — both the web process (`sync-jobs.ts`,
 * before spawning) and the sync-cli worker (immediately after parsing the
 * JobSpec off stdin) call it independently, since each is a separate process
 * with its own `redact.ts` module instance/registry.
 *
 * Skips empty-string values for cleanliness (`registerSecretValues` also
 * floors at 4 chars); does not dedupe (the registry is a `Set`, so duplicate
 * values — e.g. two accounts sharing one 1Password item — are harmless).
 *
 * Pure and dependency-free, like the rest of this module — no `fs`/`fetch`,
 * so both the webpack-bundled web app and the tsx-run CLI worker can import it.
 */
export function collectJobSecretValues(credentials: JobCredentials): string[] {
  const values: string[] = [];
  if (credentials.ynabAccessToken) values.push(credentials.ynabAccessToken);
  for (const fields of Object.values(credentials.banks)) {
    for (const value of Object.values(fields)) {
      if (value) values.push(value);
    }
  }
  return values;
}

/**
 * Providers whose fetch opens a VISIBLE browser the user may have to act in
 * (sign in / SMS code / a bot check). Part of the cross-process pipeline contract, single-
 * sourced here for its consumers (and `describeScraperError` below):
 *   - `scripts/sync-cli.ts` — selects the `showBrowser` scraper client;
 *   - `web/src/lib/sync-jobs.ts` — orders interactive accounts first in a job;
 *   - `web/src/components/dashboard/sync-progress.tsx` — keys the Chromium
 *     heads-up banner.
 * Isracard and Amex (one platform) joined on 2026-10-16: their login page sits
 * behind a Cloudflare bot challenge that a headless Chromium never clears and that
 * can ask the user to tick "verify you are human". Patch hunk 6 of the scraper
 * library waits for the challenge; the visible window is what lets the user
 * answer it (DECISIONS #79).
 * (Window sizing — hapoalim's `maxMonths: 6` — is deliberately NOT keyed off
 * this set: it's per-provider fetch policy, not interactivity.)
 */
export const INTERACTIVE_PROVIDERS: ReadonlySet<string> = new Set(['hapoalim', ...ISRACARD_FAMILY]);

/**
 * Providers whose fetch runs HEADLESS from a server context — no interactive
 * 2FA, no visible browser (the complement of `INTERACTIVE_PROVIDERS` above).
 * Single-sourced here so `scripts/sync-cli.ts` (which selects the headless
 * `ScraperClient` for these) can't drift from the shared contract.
 */
export const HEADLESS_PROVIDERS: ReadonlySet<string> = new Set(['max', 'visaCal', 'oneZero']);

/**
 * Providers whose failed sign-in the worker repeats ONCE, after the same-bank pause, when that
 * login's last recorded attempt succeeded: a rejected password (`invalidPassword`, DECISIONS
 * #96; on 2026-11-14 Cal rejected the saved Visa Cal password 15 minutes after accepting it) or
 * a dashboard that never loaded after an accepted sign-in (DECISIONS #106). Visa Cal only, on
 * purpose: each Isracard/Amex sign-in feeds its bot score (an IP block lasts days), a Hapoalim
 * sign-in sends an SMS, and Max's rejections were never measured (before 6.13.1 a wrong Max
 * password read as a stall).
 */
export const RETRY_SIGN_IN_PROVIDERS: ReadonlySet<string> = new Set(['visaCal']);

/**
 * Cal accepted the sign-in, but its dashboard never wrote the sessionStorage values the library
 * reads next (`init`, the cards; `auth-module`, the token). These are israeli-bank-scrapers
 * 6.13.0's texts for it, exactly (lib/scrapers/visa-cal.js): the first is a TIMEOUT after 10 s,
 * the one measured on 2026-11-16 (login POST 200 with the saved values). Those reads run only
 * after the library judged the sign-in a success, so the password was right. Upstream saw the
 * same in eshaham/israeli-bank-scrapers#1152: a half-deployed Cal site whose dashboard never
 * booted, fixed on Cal's side next day. Exact texts, not a suffix: another Cal error ends with
 * the title of Cal's own response. `sync-events.test.ts` holds this list equal to the library's.
 */
const CAL_SESSION_STORAGE_WAITS: ReadonlySet<string> = new Set([
  'get init data in session storage',
  'could not find "init" data in session storage',
  'get authorization header with valid token in session storage',
]);

/** Cal's dashboard never loaded after an accepted sign-in ({@link CAL_SESSION_STORAGE_WAITS}). */
export function isCalDashboardNotLoaded(provider: string, message: string | undefined): boolean {
  return provider === 'visaCal' && CAL_SESSION_STORAGE_WAITS.has(message ?? '');
}

/** A failed sign-in the worker may repeat once: Cal rejected it, or Cal's dashboard never loaded. */
export type RetryableSignInFailure = 'rejected' | 'dashboardNotLoaded';

/**
 * Which repeatable sign-in failure a scrape failure is, if any. Worked out once, where the
 * failure is read (`scrapedWindow`), and carried on the thrown error for the retry guard.
 */
export function retryableSignInFailure(
  provider: string,
  errorType: string,
  message: string
): RetryableSignInFailure | undefined {
  if (!RETRY_SIGN_IN_PROVIDERS.has(provider)) return undefined;
  if (errorType === 'invalidPassword') return 'rejected';
  if (isCalDashboardNotLoaded(provider, message)) return 'dashboardNotLoaded';
  return undefined;
}

/**
 * The one rule for repeating a failed sign-in: a repeatable failure at a provider in
 * `RETRY_SIGN_IN_PROVIDERS` (checked here again, so a failure named elsewhere can never repeat
 * an Isracard or Hapoalim sign-in), and the login's last attempt succeeded. `lastOutcome` is
 * the login's most recent recorded attempt (earlier in this job, else the newest timing
 * report). A failed attempt, the repeat included, turns the next repeat off, so a password
 * that really changed at the bank costs one extra failed sign-in there, once, and a Cal
 * outage costs one extra sign-in per outage, not one per sync.
 */
export function shouldRetrySignIn(input: {
  provider: string;
  failure: RetryableSignInFailure | undefined;
  lastOutcome: SpanOutcome | undefined;
}): boolean {
  return (
    RETRY_SIGN_IN_PROVIDERS.has(input.provider) &&
    input.failure !== undefined &&
    input.lastOutcome === 'ok'
  );
}

/**
 * The shared account-error + all-done fold for a failed job: one
 * errorType-classified account-error per account, then the terminal
 * all-done. Covers two trigger scenarios: a whole-job setup failure in the
 * sync worker (errorType 'auth', all accounts), and web/src/lib/sync-jobs.ts
 * folding a worker death (errorType 'unknown', caller pre-filters to
 * non-terminal accounts). Both call sites are wired: `runSyncJob`
 * (`sync-cli-core.ts`) calls this directly on a setup failure, and
 * `web/src/lib/sync-jobs.ts`'s `workerFailureJobState` folds these events
 * through the same `applyEvent` reducer (its own local, unchanged step is
 * overriding the resulting top-level `status` to `'error'` afterward).
 */
export function buildSetupFailureEvents(
  accountIds: string[],
  message: string,
  errorType: SyncErrorType = 'auth'
): SyncEvent[] {
  const events: SyncEvent[] = accountIds.map((accountId) => ({
    v: 1,
    accountId,
    type: 'account-error',
    errorType,
    message,
  }));
  events.push({ v: 1, accountId: '', type: 'all-done' });
  return events;
}

/**
 * The one event for a job that failed as a whole before any account ran (DECISIONS #122): the
 * worker emits it for a rules file it cannot use, and `web/src/lib/sync-jobs.ts` folds it for
 * a job that never spawned (no usable `config/accounts.json`, credentials not loaded). The
 * reducer turns it into `JobState.error`.
 */
export function jobErrorEvent(errorType: SyncErrorType, message: string): SyncEvent {
  return { v: 1, accountId: '', type: 'job-error', errorType, message };
}

/**
 * The OneZero token-failure signature, matched against `errorType + ' ' + message`.
 * The library (`israeli-bank-scrapers/lib/scrapers/one-zero.js`) surfaces an
 * expired/invalid `otpLongTermToken` as either:
 *   - the literal `createGenericError('Invalid otpLongTermToken')` (empty token
 *     field in the credentials), or
 *   - a destructure TypeError — the identity server rejects the token with
 *     `{"errorResponse":{"type":"ErrorInvalidToken"}}` (measured over mTLS,
 *     2026-09-28), so the `/getIdToken` (or `/sessions/token`) response has no
 *     `resultData` and login()'s `const { resultData: { idToken } } = …` throws
 *     (caught by `base-scraper.js`'s `scrape()` → `createGenericError(e.message)`).
 *     The wording depends on the V8 version: current Node (the owner runs 26) says
 *     "Cannot read properties of undefined (reading 'idToken')" — no `resultData`
 *     in it at all, which is why this rule missed the owner's expired token —
 *     while older V8 said "Cannot destructure property 'idToken' of
 *     'getIdTokenResponse.resultData' as it is undefined." Both are matched
 *     (`'accessToken'` for the `/sessions/token` step).
 * Deliberately NOT matched: a bare `idToken` — node-fetch transport failures embed the
 * request URL (e.g. "request to https://…/getIdToken failed, reason: getaddrinfo
 * ENOTFOUND …", "invalid json response body at https://…/getIdToken reason: …"),
 * so matching it would misclassify a network flake or a bot wall
 * (`NON_JSON_RESPONSE` below) as tokenExpired and send the user into a pointless
 * OTP refresh loop.
 */
// Both V8 wordings quote the property name, so `'idToken'` survives the next
// rewording too; the quotes are load-bearing — a URL's `…/getIdToken` never carries them.
// Since patch hunk 4 ports upstream's `mapIdentityError` (DECISIONS #94) the login returns
// a result instead of throwing. A refused saved JWT is the typed `twoFactorRetrieverMissing`
// (see `classifyScraperError`); a refused opaque token is INVALID_PASSWORD carrying the bare
// `ErrorInvalidToken`/`ErrorIdTokenRevoke` type, which only this text tells from a wrong password.
const ONEZERO_TOKEN_FAILURE =
  /resultData|otpLongTermToken|'(?:idToken|accessToken)'|\bError(?:InvalidToken|IdTokenRevoke)\b/i;

/**
 * The patched library could not use OneZero's mTLS client certificate file (DECISIONS
 * #119): it is missing, unreadable, or not a matching certificate and key. The text is the
 * library's own (`OneZeroClientCertError`, `lib/scrapers/one-zero-client-cert.js`), thrown before
 * any request, and it already says what is wrong, which path it expected and where the setup is
 * described. It is local setup, not a sign-in, block, token or network failure, so it is
 * `config` (DECISIONS #122; `unknown` until then) and its text is shown as it is. It is the
 * app's own text (our patch's loader), matched by its exact, anchored prefix: the one `config`
 * this classifier names. Matched FIRST: the path in it is the user's own, and a word in it
 * ("password", "network", "429") must never reach a later rule. `sync-events.test.ts` runs the
 * real loader to keep the two in step.
 */
const ONEZERO_CLIENT_CERT_NOT_SET_UP = /^OneZero client certificate is not set up: /;

/**
 * Puppeteer's own refusal to launch because the Chrome it pins is not in its cache (its
 * `BrowserLauncher`, thrown before anything starts). `npm install` does not download that Chrome
 * (`.puppeteerrc.cjs`), so a first real sync on a fresh checkout meets it. It is setup on this
 * machine, not a bank's answer, so it is `config`; matched by the exact, anchored start of the
 * dependency's text (a bank's own text can't begin so), and shown as {@link CHROME_NOT_INSTALLED_MESSAGE}
 * instead of the library's two-paragraph text. `sync-events.test.ts` provokes the real error to keep
 * the two in step.
 */
const CHROME_NOT_INSTALLED = /^Could not find Chrome \(ver\. /;

/**
 * Whether `message` is Puppeteer's {@link CHROME_NOT_INSTALLED} refusal. The sync's classifier and
 * `npm run doctor`'s Chrome check (`src/launcher/doctor-chrome.ts`) both read it here.
 */
export function isChromeNotInstalled(message: string): boolean {
  return CHROME_NOT_INSTALLED.test(message);
}

/**
 * Chromium flags for every browser the worker launches, headless and visible. Puppeteer starts
 * Chromium in a process group of its own, so no kill of the worker's group reaches it. Over a
 * pipe (fds 3/4) instead of a WebSocket port, Chromium exits by itself when the worker dies, even
 * by SIGKILL: the kernel closes the worker's end (DECISIONS #85; #84's reap is the backstop).
 */
export const WORKER_BROWSER_ARGS: readonly string[] = ['--remote-debugging-pipe'];

/**
 * The one command that installs the Chrome build Puppeteer pins. Naming the browser installs it
 * even though `.puppeteerrc.cjs` skips the download (DECISIONS #145).
 */
export const CHROME_INSTALL_COMMAND = 'npx puppeteer browsers install chrome';

/** What the sync screen shows for {@link CHROME_NOT_INSTALLED}: the one command that fixes it. */
export const CHROME_NOT_INSTALLED_MESSAGE =
  `Chrome for bank sign-ins is not installed. Run \`${CHROME_INSTALL_COMMAND}\` in the ` +
  'project folder, then sync again. Nothing was fetched.';

/**
 * A server answered a JSON API with a web page — in practice a bot wall. The
 * 2026-09 OneZero outage was exactly this: Cloudflare's 403 "Attention Required!"
 * page for any client without the app's mTLS certificate (the patch hunk ported
 * from israeli-bank-scrapers PR #1172 fixed the cause). Two wordings:
 *   - node-fetch's parse error on the HTML (`invalid json response body at … reason:
 *     Unexpected token '<'` / `<!DOCTYPE`), from the unpatched 6.7.1 `fetchPost`. Since
 *     6.13.0 the library uses Node's own `fetch` and no provider we sync calls the unpatched
 *     `fetchGet`, so this branch only matches older logs; it is kept because it is harmless;
 *   - the patched `fetchPost`'s own `returned with status code N and a non-JSON body`.
 * A parse error NOT about an HTML page (e.g. `Unexpected end of JSON input`) is not
 * matched — that is a truncated response, not a wall.
 */
const NON_JSON_RESPONSE =
  /invalid json response body[\s\S]*(<!DOCTYPE|<html|Unexpected token '?<)|status code (\d+) and a non-JSON body/i;

/**
 * The readable replacement for a {@link NON_JSON_RESPONSE} failure message, or
 * `null` for any other message. The raw text tells the user nothing ("Unexpected
 * token '<'") and reads like a bug in this app; this names the actual situation and
 * rules out the two fixes a user would otherwise try (password, token refresh).
 * Carries only the provider and the HTTP status — never any of the response body.
 */
export function nonJsonResponseMessage(provider: string, message: string): string | null {
  const match = NON_JSON_RESPONSE.exec(message);
  if (!match) return null;
  const status = match[2];
  return (
    `${provider}'s server answered with a web page instead of data` +
    (status ? ` (HTTP ${status})` : '') +
    ' — usually its bot protection refusing the request. This is not a password or ' +
    'token problem; nothing was imported.'
  );
}

/**
 * Anti-automation / rate-limit signature, matched against the same `errorType +
 * ' ' + message` combined string as every other rule below. Deliberately anchored
 * on the WHOLE WORD `automation` (Isracard's real "Block Automation" 429 message —
 * see "Banks and their limits" in AGENTS.md — and its synthetic test variants
 * all contain it) plus an explicit 429/"too many requests"/"access blocked" phrase
 * — NOT a bare `block` substring. A bare `block` false-positived on unrelated
 * browser console noise that has nothing to do with a bank's anti-automation
 * defenses (e.g. Chrome's "Blocked a frame with origin … from accessing a
 * cross-origin frame", which a headless scraper can legitimately log).
 */
const BLOCKED_FAILURE = /\b429\b|\bautomation\b|too many requests|access (is )?blocked/i;

/**
 * The bank refused to serve a PAGE (in practice its login page): the library's
 * `navigateTo` (`base-scraper-with-browser.js`, wording unchanged 6.7.1–6.13.3) gives up with this
 * after its retries. Measured on Isracard 2026-10-05: a 403 on `/personalarea/Login`
 * after a day of seven Isracard logins — the same IP-level anti-automation block as
 * the "Block Automation" 429, surfacing before the login form even loads. Only 403
 * and 429: a 404 is a site change and a 5xx an outage, and both keep the raw text.
 */
const PAGE_REFUSED = /Failed to navigate to url \S+, status code: (403|429)\b/i;

/**
 * Patch hunk 6's own suffix on a {@link PAGE_REFUSED} message: the Cloudflare challenge page
 * was shown but did not clear before the scraper's deadline (the user did not tick the box
 * in time, or the automatic check never finished). Waiting days is the wrong advice there.
 */
const CHALLENGE_UNFINISHED = /\(Cloudflare challenge not completed within \d+ms\)/;

/** The closing sentence of every "the bank refused us" message: rules out the password, says nothing moved. */
const NOT_A_PASSWORD_PROBLEM = 'This is not a password problem; nothing was imported.';

/** The one fix for an IP-level block: wait. Isracard/Amex blocks last days, so say so. */
function waitAdvice(provider: string): string {
  return ISRACARD_FAMILY.has(provider)
    ? 'The block usually lifts on its own within a day or a few days. Then sync ' +
        'one Isracard account at a time with a short lookback.'
    : 'Wait a while and try again later.';
}

/**
 * A "the bank refused us" message for an IP-level block: `what` was refused (e.g. "to open
 * its login page (HTTP 403)"), why, the password ruled out, and the one fix (wait).
 */
function ipBlockMessage(what: string, provider: string): string {
  return (
    `The bank refused ${what} — its bot protection is blocking this computer's internet ` +
    `connection, usually after several recent syncs. ${NOT_A_PASSWORD_PROBLEM} ${waitAdvice(provider)}`
  );
}

/** How an unanswered Cloudflare check's message starts; `failure-code.ts` reads it. */
export const BOT_CHECK_UNANSWERED_MESSAGE_START =
  "The bank's bot check (Cloudflare) was not completed";

/**
 * The readable replacement for a {@link PAGE_REFUSED} failure, or `null` for any other
 * message. Says what happened, rules out the password, and gives the one fix (wait),
 * with the Isracard-specific pacing advice where it applies. Carries the status only —
 * not the URL; the row it shows on already names the account.
 */
function pageRefusedMessage(provider: string, message: string): string | null {
  const match = PAGE_REFUSED.exec(message);
  if (!match) return null;
  if (CHALLENGE_UNFINISHED.test(message)) {
    return (
      `${BOT_CHECK_UNANSWERED_MESSAGE_START} in time in the browser window. ` +
      `Sync again and, when the window shows a "verify you are human" box, tick it. ${NOT_A_PASSWORD_PROBLEM}`
    );
  }
  return ipBlockMessage(`to open its login page (HTTP ${match[1]})`, provider);
}

/**
 * The library's in-page fetch gave up on a request the bank refused after sign-in (6.13.0
 * wording, `assertAutomationNotBlocked` in `lib/helpers/fetch.js`): the response was a 429,
 * or its body said "block automation" / "bot detection". The raw text goes on to advise
 * residential proxies and `showBrowser`, which is library-user advice, not this app's.
 */
const REQUEST_REFUSED = /Automation detected and blocked by server\. Status: (\d+)/;

/**
 * The readable replacement for a {@link REQUEST_REFUSED} failure, or `null` for any other
 * message. Carries the HTTP status (left out for a 200 whose body said "blocked") — not the
 * URL, which the account row already implies.
 */
function requestRefusedMessage(provider: string, message: string): string | null {
  const match = REQUEST_REFUSED.exec(message);
  if (!match) return null;
  const status = match[1] === '200' ? '' : ` (HTTP ${match[1]})`;
  return ipBlockMessage(`a request after sign-in${status}`, provider);
}

/**
 * Isracard's and Amex's sign-in stopped at its first request, `ValidateIdData` (the ID and card
 * number check), which goes out before the password: the library's text, with patch hunk 10's
 * description of the answer in the parentheses (its shape or a numeric status, never the bank's
 * text). The whole message must match.
 */
const FIRST_SIGN_IN_STEP_REFUSED = /^unknown error during login(?: (\(ValidateIdData: [^()]+\)))?$/;

/**
 * The readable replacement for a {@link FIRST_SIGN_IN_STEP_REFUSED} failure, or `null` for any
 * other message or provider. The cause is not known, so it is not guessed: the type stays
 * `unknown`, and the text says what is known and how to tell the bank's trouble from ours.
 */
function firstSignInStepMessage(provider: string, message: string): string | null {
  if (!ISRACARD_FAMILY.has(provider)) return null;
  const match = FIRST_SIGN_IN_STEP_REFUSED.exec(message);
  if (!match) return null;
  const bank = provider === 'amex' ? 'Amex' : 'Isracard';
  return (
    `${bank} stopped the sign-in at its first step (the ID and card number check), before the ` +
    'password was sent; nothing was imported. Check that you can sign in on the ' +
    `${bank} website: if you can't either, the problem is on their side. If you can, wait a ` +
    `while, then retry one card.${match[1] ? ` ${match[1]}` : ''}`
  );
}

/**
 * Node/fetch transport-failure signature: the loose `timeout`/`network` substring
 * checks below plus the common Node/fetch error codes a scraper's underlying HTTP
 * client can throw (DNS failure, connection reset/refused, name-resolution retry
 * exhaustion). `timed? ?out` matches "timeout", "timed out" and "time out" as one
 * whole word/phrase (word-bounded, so it doesn't fire mid-word).
 *
 * Exported — a Node/fetch transport failure looks the same regardless of which
 * layer threw it, so this is the ONE definition, shared by this module's
 * `classifyScraperError` (below) and `run-account-sync.ts`'s narrower message-based
 * fallback classifier (`classifyErrorMessage`, for a thrown value with no
 * `syncErrorType` attached — chiefly the YNAB client's plain `Error`s). `BLOCKED_FAILURE`
 * stays a SEPARATE, narrower definition in each file — see `run-account-sync.ts`'s
 * copy for why.
 */
export const NETWORK_FAILURE =
  /\btimed? ?out\b|\bnetwork\b|ECONN(RESET|REFUSED)|ENOTFOUND|EAI_AGAIN|fetch failed/i;

/**
 * Map a scraper failure to a client-safe `SyncErrorType` classification.
 *
 * Rules run IN ORDER on `combined = \`${errorType} ${message}\`` and the FIRST
 * match wins — the order is load-bearing, not just each rule's own pattern:
 *
 *   0. OneZero's client certificate file is not set up
 *      ({@link ONEZERO_CLIENT_CERT_NOT_SET_UP}) → config, before any rule can read the
 *      user's path inside the message.
 *   0b. Puppeteer's Chrome is not installed ({@link CHROME_NOT_INSTALLED}) → config, for the same
 *      reason: its text carries the cache path.
 *   1. OneZero token failure — provider-aware, and case-insensitive on BOTH
 *      the provider string and the message, so a differently-cased `provider`
 *      (e.g. `'onezero'`) can't silently skip this branch. Checked first so a
 *      genuine token failure is never masked by a rule below.
 *   1b. A Cal dashboard that never loaded after an accepted sign-in
 *      ({@link isCalDashboardNotLoaded}) → network, whether the library reported a TIMEOUT
 *      or a GENERIC error for it: a site-side failure that usually passes on the next sync.
 *   2. A stalled login (`LOGIN_STALLED` below) → auth. Checked BEFORE the timeout
 *      rule: the library reports it as a timeout, but the cause is almost always a
 *      wrong saved password.
 *   3. Timeout (`errorType === 'timeout'` or a `timed out`-shaped message) —
 *      checked BEFORE the auth rules. A selector-timeout message often
 *      names the selector it was waiting on (e.g. "waiting for selector
 *      #password timed out"); running the loose `password` check first
 *      misclassified a plain navigation timeout as an auth failure.
 *   4. Blocked (`BLOCKED_FAILURE` above) — anti-automation / rate-limit — a
 *      web page where JSON was expected (`NON_JSON_RESPONSE` above, a bot wall), or
 *      a login page refused with a 403/429 (`PAGE_REFUSED` above). The library's
 *      in-page "Automation detected" refusal (`REQUEST_REFUSED`) needs no rule of
 *      its own: `BLOCKED_FAILURE`'s `automation` already matches it.
 *      After rule 1, so a genuine `resultData` token failure still wins.
 *   5. Auth via `errorType` (`invalidPassword`/`changePassword`).
 *   6. Network via `NETWORK_FAILURE` above (transport codes / substrings).
 *   7. Auth via a loose `password` substring — LAST, so it only claims a message
 *      no more specific rule above already claimed (e.g. `HTTP 429` + a password
 *      mention still classifies as `blocked`, not `auth` — rule 4 runs first).
 *   8. `unknown`.
 *
 * `config` only for rules 0 and 0b, setup text from our patched certificate loader and from Puppeteer's launcher: a
 * bank's text can mention a path or a word like "configuration", and a configuration problem is
 * only ever named by the app's own producers (DECISIONS #122).
 */
export function classifyScraperError(
  provider: string,
  errorType: string,
  message: string
): SyncErrorType {
  const combined = `${errorType} ${message}`;
  if (ONEZERO_CLIENT_CERT_NOT_SET_UP.test(message)) return 'config';
  if (isChromeNotInstalled(message)) return 'config';
  if (
    provider.toLowerCase() === 'onezero' &&
    (errorType === 'twoFactorRetrieverMissing' || ONEZERO_TOKEN_FAILURE.test(combined))
  ) {
    return 'tokenExpired';
  }
  if (isCalDashboardNotLoaded(provider, message)) return 'network';
  if (LOGIN_STALLED.test(message)) return 'auth';
  if (errorType === 'timeout' || /\btimed? ?out\b/i.test(combined)) return 'network';
  if ([BLOCKED_FAILURE, NON_JSON_RESPONSE, PAGE_REFUSED].some((r) => r.test(combined))) {
    return 'blocked';
  }
  if (errorType === 'invalidPassword' || errorType === 'changePassword') return 'auth';
  if (NETWORK_FAILURE.test(combined)) return 'network';
  if (/\bpassword\b/i.test(combined)) return 'auth';
  return 'unknown';
}

/**
 * OneZero refused the saved `idToken` (the library's TWO_FACTOR_RETRIEVER_MISSING). Its expiry
 * is ten years out, so in practice this is a revocation: OneZero keeps ONE phone sign-in per
 * account, and a sign-in on the OneZero phone app revoked ours (`ErrorIdTokenRevoke`, measured
 * 2026-11-15, DECISIONS #100). The refresh is the same sign-in, so it signs the phone app out.
 */
const ONEZERO_SIGNED_OUT_MESSAGE =
  'OneZero signed this app out. The usual cause is a sign-in on the OneZero phone app: ' +
  'OneZero keeps one phone sign-in per account. Click "Refresh token" for one phone call; ' +
  'that signs the phone app out in turn.';

/** {@link isCalDashboardNotLoaded}'s readable text, the library's own kept in parentheses. */
function calDashboardNotLoadedMessage(provider: string, message: string): string | null {
  if (!isCalDashboardNotLoaded(provider, message)) return null;
  return (
    'Cal accepted the sign-in, but its website never finished loading the account afterwards. ' +
    "This is a problem on Cal's side, not the saved password, and nothing was imported. It " +
    "usually passes on the next sync; if it keeps failing, Cal's site is having trouble, so " +
    `try again later. (${message})`
  );
}

/**
 * The post-login `waitForRedirect` gave up: the page never left the login screen (the
 * library's wording, unchanged 6.7.1–6.13.3). Measured on Max 2026-09-27 — a wrong saved password
 * showed no error popup the library recognized, so this timeout was all that came back. Since
 * 6.13.1 Max signs in through its web API and reports a wrong password as INVALID_PASSWORD
 * (DECISIONS #159); other providers' post-login waits still end in this text.
 */
const LOGIN_STALLED = /^waiting for redirect from /i;

/**
 * Classify a failed scrape AND phrase it for the sync screen. Sign-in failures get a
 * sentence naming the credential entry to fix; everything else keeps the library's
 * text. The raw text stays in parentheses where it carries detail, so a site change
 * is still diagnosable. Never an empty message (CHANGE_PASSWORD carries none). A bot
 * wall gets {@link nonJsonResponseMessage}'s readable text, a refused login page
 * {@link pageRefusedMessage}'s and a request refused after sign-in
 * {@link requestRefusedMessage}'s, so a caller can't get `blocked` while still showing
 * "Unexpected token '<'", a bare "status code: 403" or the library's proxy advice.
 */
export function describeScraperError(
  provider: string,
  errorType: string,
  message: string,
  itemName: string
): { type: SyncErrorType; message: string } {
  const type = classifyScraperError(provider, errorType, message);
  // Already the readable setup message (see ONEZERO_CLIENT_CERT_NOT_SET_UP): shown as it is.
  if (ONEZERO_CLIENT_CERT_NOT_SET_UP.test(message)) return { type, message };
  if (isChromeNotInstalled(message)) return { type, message: CHROME_NOT_INSTALLED_MESSAGE };
  const entry = `the "${itemName}" login in 1Password`;
  if (type === 'auth' && LOGIN_STALLED.test(message)) {
    const causes = INTERACTIVE_PROVIDERS.has(provider)
      ? `the usual causes are a wrong or expired password in ${entry}, ` +
        'or a sign-in, SMS or "verify you are human" step in the browser window that was not ' +
        'finished in time'
      : `the usual cause is a wrong or expired password in ${entry}`;
    return {
      type,
      message:
        'Sign-in failed — check the saved password. The login page never moved on after ' +
        `the username and password were submitted; ${causes}. (${message})`,
    };
  }
  if (type === 'auth' && errorType === 'invalidPassword') {
    return {
      type,
      message: `Sign-in failed — wrong username or password. Fix ${entry}, restart the app, then sync again.`,
    };
  }
  if (type === 'auth' && errorType === 'changePassword') {
    return {
      type,
      message:
        "Sign-in failed — the bank requires a password change. Change it on the bank's " +
        `website, update ${entry}, restart the app, then sync again.`,
    };
  }
  if (type === 'tokenExpired' && errorType === 'twoFactorRetrieverMissing') {
    return { type, message: ONEZERO_SIGNED_OUT_MESSAGE };
  }
  return {
    type,
    message:
      calDashboardNotLoadedMessage(provider, message) ??
      nonJsonResponseMessage(provider, message) ??
      pageRefusedMessage(provider, message) ??
      requestRefusedMessage(provider, message) ??
      firstSignInStepMessage(provider, message) ??
      (message || `The bank scraper failed without a message (${errorType}).`),
  };
}

/**
 * The full spec `web/src/lib/sync-jobs.ts`'s `startSyncJob` writes to the spawned
 * CLI's stdin (one JSON blob, read once by `scripts/sync-cli.ts`'s `main()`).
 * `credentials` holds RAW secret values — this value must NEVER be logged or
 * emitted verbatim, and any error encountered while parsing/validating it must stay
 * generic — never echo a snippet of the raw stdin text, which could contain those
 * secrets.
 */
export interface JobSpec {
  budgetId: string; // e.g. "last-used"
  sessionsDir: string; // absolute path to data/sessions
  historySinceDate: string; // broad date for the payee→category map
  staggerMs: number; // delay before each further sign-in to one bank, in its lane (Isracard 429 avoidance)
  showBrowser: boolean;
  accounts: AccountSyncInput[]; // each account is already in run-account-sync's input shape
  credentials: JobCredentials; // YNAB token + bank credentials — see doc comment above
  /** The web job id, so the run's timing report can be matched to it. */
  jobId?: string;
  /**
   * The job's place in the trace of the request that started it (a W3C `traceparent`), so what
   * the worker logs is found by the same id (DECISIONS #173). Absent: the worker starts its own.
   */
  traceparent?: string;
  /** Server clock (ms) when the sync was requested — the report's start latency. */
  requestedAt?: number;
  /** Where the worker writes its timing report (`<root>/data/sync-timings`); absent → none. */
  timingsDir?: string;
  /**
   * What the job does: `'sync'` (absent means this) copies rows into review sessions, `'check'`
   * reads each account's balance and rows and compares them with YNAB, writing nothing to YNAB
   * and no session.
   */
  kind?: 'sync' | 'check';
  /** Where each account's balance check goes, from a check job or a sync (`<root>/data/reconcile/checks`). */
  checksDir?: string;
}
