/**
 * Web-side credential lifecycle — in-memory, globalThis-backed state around the
 * ONE read of 1Password the app does at startup.
 *
 * SERVER-ONLY. This module (transitively) pulls in `node:child_process` via
 * `@credentials/credential-load` and `@credentials/op-token-item` — it must never be
 * imported by a client component. `credentials-gate.tsx` talks to it only through
 * the `/api/credentials/*` routes; it does NOT import this module directly.
 *
 * `loadCredentials()` is called exactly twice in normal operation: once from
 * `instrumentation.ts` at server boot, and again whenever the gate's "Unlock
 * 1Password & Retry" button POSTs `/api/credentials/reload`. Everything else
 * (`getYnabToken`, `getBankCredentialsMap`, `updateBankField`, ...) reads/writes
 * the single in-memory bundle produced by that load.
 *
 * globalThis-backed state: Next.js dev can load separate module instances of this
 * file per route segment (e.g. `/api/credentials/status` vs `/api/credentials/reload`
 * vs `instrumentation.ts`), so a plain module-level variable would NOT be shared
 * across them — see the identical rationale + pattern in `web/src/lib/sync-jobs.ts`.
 * A globalThis singleton survives that.
 *
 * The loader (`@credentials/credential-load`, DECISIONS #175) reads each login from its own
 * 1Password item, as `config/accounts.json` says, in one `op inject`. The app never writes a
 * login: the one thing it saves, a OneZero sign-in's token and phone, goes to an item of its own
 * (`<item>-tokens`, `@credentials/op-token-item`, DECISIONS #162).
 */

import type { PlannedLogin } from '@credentials/credential-plan';
import { collectSecretValues } from '@credentials/credential-store';
import { loadConfiguredCredentials } from '@credentials/credential-load';
import {
  isTokenItemOneZeroField,
  TOKEN_ITEM_ONEZERO_FIELDS,
  withOneZeroToken,
  writeTokenItem,
  type TokenItemContent,
} from '@credentials/op-token-item';
import {
  CredentialBundleParseError,
  CredentialConfigError,
  CredentialReadError,
  CredentialsNotLoadedError,
  type CredentialBundle,
} from '@credentials/types';
import { describeError, redact, registerSecretValues } from '@sync/redact';
import { demoCredentialBundle, isDemoMode } from '@sync/demo-mode';
import { activeLogFile, logEvent } from '@sync/log-file';
import { getConfigDir } from './accounts-config';
import { requireYnabAcknowledged } from './ynab-acknowledgement';

export type CredentialStatusValue = 'unloaded' | 'loading' | 'ready' | 'error';
export type CredentialErrorKind = 'read' | 'parse' | 'config' | 'unknown';

interface CredentialState {
  status: CredentialStatusValue;
  bundle?: CredentialBundle;
  /**
   * The token item's content as last read or saved (DECISIONS #162). Absent when there is no
   * OneZero login, or before the first save when the item does not exist yet.
   */
  tokens?: TokenItemContent;
  /** What the bundle was read for; absent for the fake and demo bundles, which read nothing. */
  logins?: PlannedLogin[];
  /**
   * The OneZero logins with something saved in the token item; absent while that is not known. It
   * outlives a failed load: only this process saves there, and it saves nothing while not ready.
   */
  savedOneZero?: Set<string>;
  /** Set by `readSavedTokensOnNextLoad`, for one load: if that one fails, the next is as before. */
  wantTokens?: boolean;
  errorMessage?: string;
  errorKind?: CredentialErrorKind;
  /** True when an in-memory edit (`updateBankField`) hasn't made it back to the token item. */
  dirty?: boolean;
  /** Redacted message from the most recent failed token-item write, while `dirty`. */
  pendingPersistError?: string;
}

/** The ONLY thing `getCredentialStatus()` ever returns — values never included. */
export interface CredentialStatusProjection {
  status: CredentialStatusValue;
  errorMessage?: string;
  errorKind?: CredentialErrorKind;
  dirty?: boolean;
  pendingPersistError?: string;
  /** Item names only (not secret) — useful for diagnostics once the bundle is ready. */
  bankItemNames?: string[];
  /** Present (and `true`) only in demo mode: the bundle is the demo's invented one (DECISIONS #129). */
  demo?: true;
  /**
   * The log file the server writes, relative to the project root, while it really writes one
   * (DECISIONS #125): the gate names it on an error only then.
   */
  logFile?: string;
}

type LoadResult = { status: CredentialStatusValue; errorMessage?: string };

const globalForCredentials = globalThis as typeof globalThis & {
  __credentialState?: CredentialState;
  /** The in-flight `loadCredentials()` promise, so concurrent callers share ONE read. */
  __credentialLoad?: Promise<LoadResult>;
};

function getState(): CredentialState {
  return (globalForCredentials.__credentialState ??= { status: 'unloaded' });
}

/** Test-only: drop the globalThis singleton so each test starts from 'unloaded'. */
export function __resetCredentialStateForTests(): void {
  delete globalForCredentials.__credentialState;
  delete globalForCredentials.__credentialLoad;
}

/**
 * TEST-ONLY escape hatch: when the env var `YNAB_SYNC_FAKE_CREDENTIALS` is set
 * to `'1'`, `loadCredentials()` (and the write paths below) short-circuit —
 * no `op` invocation, no `loadConfiguredCredentials`/`writeTokenItem` call at all — so
 * the app boots to a `'ready'` state without 1Password installed or unlocked.
 * This exists so the Playwright e2e suite can run hermetically; it must never
 * change behavior when the var is unset. Demo mode (`isDemoMode()`, DECISIONS #129) takes
 * the same path with the demo's own bundle: a demo server never runs `op`.
 *
 * Real YNAB/bank calls made with the installed fake token/fields will fail
 * with an ordinary auth error at the actual API/scraper boundary — e2e specs
 * that exercise those paths already stub that boundary directly (`page.route`
 * on `/api/sessions/:id/import`, `/api/ynab/*`, etc.) and never reach far
 * enough to notice.
 *
 * Read fresh on every call (never cached at module-load time) so unit tests
 * that flip it via `vi.stubEnv`/`process.env` mid-run stay deterministic, and
 * so this can never accidentally "stick" from an earlier import.
 */
export function isFakeCredentialsMode(): boolean {
  return process.env.YNAB_SYNC_FAKE_CREDENTIALS === '1' || isDemoMode();
}

/**
 * Fresh copy of the obviously-fake ready bundle installed by fake-credentials
 * mode — a new object each call so nothing can mutate a shared literal. In demo mode
 * (`isDemoMode`, which also turns fake-credentials mode on) it is the demo's invented bundle:
 * the demo token and one item per demo login. Demo mode wins over `YNAB_SYNC_FAKE_CREDENTIALS`.
 */
function makeFakeBundle(): CredentialBundle {
  if (isDemoMode()) return demoCredentialBundle();
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    ynab: { accessToken: 'fake-test-token' },
    banks: {
      'Fake-Item': {
        provider: 'max',
        fields: { username: 'fake', password: 'fake-password' },
      },
    },
  };
}

/**
 * Run (or re-run) the one read of every credential — never throws; see
 * `loadCredentialsOnce` for the state machine. SINGLE-FLIGHT: while a load is in flight,
 * every further call returns that same promise. The read is a blocking
 * `execFileSync` that can sit on the 1Password biometric prompt, and two `POST
 * /api/credentials/reload` requests in flight at once (the gate's button clicked twice, a
 * second tab) would otherwise each run their own — two prompts for one unlock. The
 * promise is dropped the moment it settles: this is not a cache, a later call loads afresh.
 */
export function loadCredentials(): Promise<LoadResult> {
  const g = globalForCredentials;
  if (g.__credentialLoad) return g.__credentialLoad;
  const inFlight = loadCredentialsOnce().finally(() => {
    if (g.__credentialLoad === inFlight) delete g.__credentialLoad;
  });
  g.__credentialLoad = inFlight;
  return inFlight;
}

/** Every load is logged here, so one from the credentials screen is recorded like the boot's. */
function logLoaded(bundle: CredentialBundle): void {
  const bankItems = Object.keys(bundle.banks).length;
  logEvent('credentials.loaded', {
    msg: `[credentials] loaded OK (${bankItems} bank item(s))`,
    attrs: { bankItems },
  });
}

/** Whether a bundle entry is a OneZero login, the only kind the token item holds. */
function isOneZero(entry: { provider: string }): boolean {
  return entry.provider === 'oneZero';
}

/**
 * Never throws — every failure is captured into the state's `status`/`errorKind`/
 * `errorMessage` and reflected in the returned object instead. Safe to call
 * repeatedly: a later call fully overwrites whatever state an earlier call left
 * (including clearing a stale `dirty`/`pendingPersistError` — a successful reload
 * reflects what 1Password holds now, so any prior "in-memory edit not
 * yet persisted" is moot).
 *
 * DIRTY GUARD: if a previous in-memory edit is still `dirty` (its write to the
 * token item failed), reloading would silently DISCARD that edit and restore the
 * OLD value from 1Password — and that old value isn't just stale, it can be actively
 * wrong: e.g. a rotated OneZero long-term OTP token may already have
 * invalidated the previous value server-side, so reloading it back in
 * would restore a dead token. So a dirty call first retries
 * `persistPendingChanges()` — if that succeeds, there is nothing left to lose
 * and the reload proceeds normally below. If the retry ALSO fails, the reload
 * is ABORTED entirely: the current in-memory state (`status: 'ready'`, still
 * `dirty`, bundle intact) is left untouched, and this returns an explanatory
 * `errorMessage` WITHOUT flipping `status` to `'error'` — the session keeps
 * working with the pending edit rather than losing it.
 *
 * The read of `config/accounts.json` is asynchronous; the `op` call after it is a blocking
 * `execFileSync` that can sit on the 1Password biometric prompt.
 */
async function loadCredentialsOnce(): Promise<LoadResult> {
  const state = getState();

  // TEST-ONLY fake-credentials mode: install a fresh fake bundle and return
  // 'ready' immediately, bypassing the dirty guard/op entirely below. This
  // also covers `/api/credentials/reload` re-installing the fake bundle.
  // Deliberately registers nothing with redact(): these are placeholder strings, and
  // 'fake' (4 chars) would scrub ordinary log text.
  if (isFakeCredentialsMode()) {
    state.status = 'ready';
    state.bundle = makeFakeBundle();
    delete state.tokens;
    delete state.logins;
    state.savedOneZero = new Set();
    delete state.errorMessage;
    delete state.errorKind;
    delete state.dirty;
    delete state.pendingPersistError;
    logLoaded(state.bundle);
    return { status: 'ready' };
  }

  if (state.dirty) {
    const retry = persistPendingChanges();
    if (!retry.persisted) {
      return {
        status: state.status,
        errorMessage:
          'unsaved credential changes could not be written to 1Password — retry save before reloading',
      };
    }
  }

  state.status = 'loading';
  // Any prior in-memory edit not yet persisted is moot the moment we start a fresh load:
  // success replaces the bundle wholesale; failure drops it entirely (so there is nothing
  // left to be "dirty" about either way). (The dirty-guard above already retried/aborted,
  // so by this point there is nothing pending to clear here — this is just belt-and-braces.)
  delete state.dirty;
  delete state.pendingPersistError;

  const readSavedTokens = state.wantTokens === true;
  delete state.wantTokens;
  try {
    const { bundle, tokens, logins } = await loadConfiguredCredentials(getConfigDir(), {
      readSavedTokens,
    });
    state.bundle = bundle;
    state.logins = logins;
    if (readSavedTokens || logins.some(isOneZero)) {
      state.savedOneZero = new Set(Object.keys(tokens?.oneZero ?? {}));
    } else {
      delete state.savedOneZero;
    }
    if (tokens) state.tokens = tokens;
    else delete state.tokens;
    state.status = 'ready';
    delete state.errorMessage;
    delete state.errorKind;
    // The web process logs child stderr and renders error text; make sure redact() knows
    // every loaded value from boot, not only after the first sync registers them.
    // Additive for the process lifetime: after a reload with rotated values the old ones
    // stay registered too — over-redacting a stale secret is harmless.
    registerSecretValues(collectSecretValues(bundle));
    logLoaded(bundle);
  } catch (error) {
    state.status = 'error';
    delete state.bundle;
    delete state.tokens;
    delete state.logins;
    if (error instanceof CredentialReadError) {
      state.errorKind = 'read';
      state.errorMessage = redact(error.message);
    } else if (error instanceof CredentialBundleParseError) {
      state.errorKind = 'parse';
      state.errorMessage = redact(error.message);
    } else if (error instanceof CredentialConfigError) {
      state.errorKind = 'config';
      state.errorMessage = redact(error.message);
    } else {
      state.errorKind = 'unknown';
      state.errorMessage = describeError(error);
    }
    logEvent('credentials.load_failed', {
      msg: '[credentials] failed to load',
      code: 'CREDENTIALS_LOAD_FAILED',
      error,
      attrs: { kind: state.errorKind },
    });
  }

  return state.errorMessage !== undefined
    ? { status: state.status, errorMessage: state.errorMessage }
    : { status: state.status };
}

/**
 * Public projection of the credential state — status, error info, dirty/persist
 * info, and (once ready) the bank item names only. NEVER the bundle or any field
 * value — this is the only thing the `/api/credentials/*` routes are allowed to
 * serialize back to the client.
 */
export function getCredentialStatus(): CredentialStatusProjection {
  const state = getState();
  const projection: CredentialStatusProjection = { status: state.status };
  if (state.errorMessage !== undefined) projection.errorMessage = state.errorMessage;
  if (state.errorKind !== undefined) projection.errorKind = state.errorKind;
  if (state.dirty !== undefined) projection.dirty = state.dirty;
  if (state.pendingPersistError !== undefined) {
    projection.pendingPersistError = state.pendingPersistError;
  }
  if (state.status === 'ready' && state.bundle) {
    projection.bankItemNames = Object.keys(state.bundle.banks);
  }
  if (isDemoMode()) projection.demo = true;
  const logFile = activeLogFile();
  if (logFile !== null) projection.logFile = logFile;
  return projection;
}

/** One login of the loaded bundle; `refs` is absent for a fake or demo one. */
export interface LoadedLogin {
  itemName: string;
  provider: string;
  refs?: Record<string, string>;
}

/**
 * The logins the running bundle holds, or null unless it is ready. The references name vaults and
 * items: they stay on the server.
 */
export function getLoadedLogins(): LoadedLogin[] | null {
  const state = getState();
  if (state.status !== 'ready' || !state.bundle) return null;
  if (state.logins) return state.logins;
  return Object.entries(state.bundle.banks).map(([itemName, { provider }]) => ({
    itemName,
    provider,
  }));
}

/**
 * The names of the OneZero logins with a saved token or phone, or null when the token item has
 * not been read in this process, or the last good load had no OneZero account and nobody had asked
 * for the tokens (`readSavedTokensOnNextLoad`). A failed load keeps the last answer, so a source
 * that cannot be loaded can still be corrected.
 */
export function getSavedOneZeroLogins(): ReadonlySet<string> | null {
  return getState().savedOneZero ?? null;
}

/**
 * Make the next load read the token item even with no OneZero account, so that the first one can
 * be added knowing which names have a token (DECISIONS #1082). Reads nothing itself.
 */
export function readSavedTokensOnNextLoad(): void {
  getState().wantTokens = true;
}

/** Internal accessor — throws {@link CredentialsNotLoadedError} unless the bundle is ready. */
function getBundle(): CredentialBundle {
  const state = getState();
  if (state.status !== 'ready' || !state.bundle) {
    throw new CredentialsNotLoadedError();
  }
  return state.bundle;
}

/**
 * The loaded YNAB access token. Throws {@link CredentialsNotLoadedError} unless ready, then
 * `ApiError(428)` until YNAB's third-party notice is acknowledged (DECISIONS #158): every call
 * to YNAB takes its token here, so this is the one place that holds the rule for all of them.
 */
export function getYnabToken(): string {
  const token = getBundle().ynab.accessToken;
  requireYnabAcknowledged();
  return token;
}

/**
 * `{itemName: fields}` projection of every bank/credit-card credential entry, for
 * injecting into `ScraperClient` (a later task). Throws {@link CredentialsNotLoadedError}
 * unless ready.
 */
export function getBankCredentialsMap(): Record<string, Record<string, string>> {
  const bundle = getBundle();
  const map: Record<string, Record<string, string>> = {};
  for (const [itemName, entry] of Object.entries(bundle.banks)) {
    map[itemName] = { ...entry.fields };
  }
  return map;
}

/**
 * Save one field of a OneZero login: its long-lived token (`otpLongTermToken`) or its phone, the
 * only values the app obtains itself (DECISIONS #162). Updates the in-memory bundle, then writes
 * the token item (`<item>-tokens`). It never writes a login, so no save rewrites a
 * bank password.
 *
 * Throws {@link CredentialsNotLoadedError} unless ready. Throws a plain `Error` for an unknown
 * item, an item that is not a OneZero login, or any other field.
 *
 * The in-memory update happens before the write, so it survives a failed write: the caller sees
 * the new value on any later `getBankCredentialsMap()` call. On success `dirty` and
 * `pendingPersistError` are cleared. On failure `dirty` is set, `pendingPersistError` carries
 * the redacted message (an `execFileSync` message carries `op`'s stderr), and
 * `{ persisted: false, error }` is returned. Each write sends the whole token item, so the last
 * write's result is what 1Password holds.
 */
export function updateBankField(
  itemName: string,
  field: string,
  value: string
): { persisted: boolean; error?: string } {
  const state = getState();
  const bundle = getBundle();

  const entry = bundle.banks[itemName];
  if (!entry) {
    throw new Error(`updateBankField: unknown bank credential item "${itemName}"`);
  }
  if (!isOneZero(entry) || !isTokenItemOneZeroField(field)) {
    throw new Error(
      `updateBankField: the app saves only a OneZero login's ${TOKEN_ITEM_ONEZERO_FIELDS.join(
        ' or '
      )}; "${itemName}" field "${field}" is not one`
    );
  }

  entry.fields[field] = value;
  // A rotated value (a refreshed OneZero token) must be scrubbed from logs from now on, not
  // only after the next full load or the next sync registers a job's subset.
  if (!isFakeCredentialsMode()) registerSecretValues([value]);

  const tokens = withOneZeroToken(state.tokens ?? null, itemName, { [field]: value });
  state.tokens = tokens;
  (state.savedOneZero ??= new Set()).add(itemName);

  // TEST-ONLY: never call the real (op-backed) write in fake-credentials mode — report
  // success as if persisted, keeping this path fully hermetic.
  if (isFakeCredentialsMode()) {
    delete state.dirty;
    delete state.pendingPersistError;
    return { persisted: true };
  }

  return writeTokens(state, tokens);
}

function logSaveFailed(error: unknown): void {
  logEvent('credentials.save_failed', {
    msg: '[credentials] could not save to 1Password; the value is in memory only',
    code: 'CREDENTIALS_SAVE_FAILED',
    error,
  });
}

/** One token-item write; records the outcome on `state` and in the log. Never throws. */
function writeTokens(
  state: CredentialState,
  tokens: TokenItemContent
): { persisted: boolean; error?: string } {
  try {
    writeTokenItem(tokens);
    delete state.dirty;
    delete state.pendingPersistError;
    logEvent('credentials.saved', { msg: '[credentials] saved to 1Password' });
    return { persisted: true };
  } catch (error) {
    logSaveFailed(error);
    const message = describeError(error);
    state.dirty = true;
    state.pendingPersistError = message;
    return { persisted: false, error: message };
  }
}

/**
 * Retry the token-item write when a previous one is still pending (`dirty === true`). A no-op
 * (`{ persisted: true }`) when there is nothing pending. Never throws — if credentials aren't
 * ready (shouldn't happen given `dirty` is only ever set from `updateBankField`, which requires
 * ready), it reports `{ persisted: false, error }` instead. Never writes a login.
 */
export function persistPendingChanges(): { persisted: boolean; error?: string } {
  const state = getState();
  if (!state.dirty) {
    return { persisted: true };
  }
  // TEST-ONLY: shouldn't happen (updateBankField never sets dirty under
  // fake-credentials mode), but guard anyway so a retry can never reach the real `op`.
  if (isFakeCredentialsMode()) {
    delete state.dirty;
    delete state.pendingPersistError;
    return { persisted: true };
  }
  if (state.status !== 'ready' || !state.bundle || !state.tokens) {
    logSaveFailed(new CredentialsNotLoadedError());
    return { persisted: false, error: 'credentials not loaded' };
  }
  return writeTokens(state, state.tokens);
}
