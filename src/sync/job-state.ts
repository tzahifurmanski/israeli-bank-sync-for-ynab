/**
 * Pure reducer that folds the CLI's `SyncEvent` stream into a `JobState`.
 * The `/api/sync` route applies each NDJSON line from the
 * spawned CLI through `applyEvent`; `/api/sync/status` returns the accumulated
 * state; the real `SyncRunner` maps it to a `SyncSnapshot`.
 *
 * Pure + dependency-free (no fs / fetch / clock: a caller that wants a pause's end stamped
 * passes the time it received the event) → unit-tested by `npm run test:sync`. Per-account errors are recorded on the account, NOT the
 * job — one account failing never flips the whole job to failed. Only a `job-error` event (the
 * job failed before any account ran) sets the job's own `error` (DECISIONS #122).
 */

import type { JobState, AccountProgress, SyncEvent, AccountPhase } from './sync-events.js';

/**
 * Whether an account phase is terminal — won't be advanced by any further
 * event. Deliberately does NOT introduce a distinct 'cancelled' `AccountPhase`
 * (see `sync-events.ts`'s `AccountPhase` union): that would ripple into
 * `web/src/lib/sync-runner.ts`'s parallel `SyncPhase` union for no benefit —
 * a cancelled-before-finishing account is folded into 'error' with a
 * synthetic message instead.
 */
function isTerminal(phase: AccountPhase): boolean {
  return phase === 'done' || phase === 'error';
}

/**
 * Build the initial all-queued state for a job over the given accounts. A name or provider the
 * caller does not know (an account missing from `config/accounts.json`) stays absent.
 */
export function initJobState(
  jobId: string,
  accounts: Array<Pick<AccountProgress, 'accountId' | 'name' | 'provider' | 'retry'>>
): JobState {
  return {
    jobId,
    status: 'running',
    accounts: accounts.map((a): AccountProgress => ({
      accountId: a.accountId,
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.provider !== undefined ? { provider: a.provider } : {}),
      ...(a.retry !== undefined ? { retry: a.retry } : {}),
      phase: 'queued',
      fetched: 0,
    })),
  };
}

/** A pause length worth counting down: a finite, non-negative number of ms. */
const isPauseLength = (ms: unknown): ms is number =>
  typeof ms === 'number' && Number.isFinite(ms) && ms >= 0;

/** Merge an event's fields into one account (immutably). */
function updateAccount(
  prev: AccountProgress,
  event: SyncEvent,
  receivedAt: number | undefined
): AccountProgress {
  const next: AccountProgress = { ...prev };

  // Count fields are merged whenever present (counts / account-done events).
  if (event.fetched !== undefined) next.fetched = event.fetched;
  if (event.matched !== undefined) next.matched = event.matched;
  if (event.neu !== undefined) next.neu = event.neu;
  if (event.pending !== undefined) next.pending = event.pending;
  if (event.sessionId !== undefined) next.sessionId = event.sessionId;
  if (event.durationMs !== undefined) next.durationMs = event.durationMs;
  if (event.waitMs !== undefined) next.waitMs = event.waitMs;
  if (event.missingWindows !== undefined) next.missingWindows = event.missingWindows;

  switch (event.type) {
    case 'phase':
      if (event.phase) {
        next.phase = event.phase;
        if (event.phase === 'connect' || event.phase === 'match' || event.phase === 'categorize') {
          delete next.signInWaiting;
        }
      }
      break;
    case 'sign-in-waiting':
      if (event.signInWaiting === false) {
        delete next.signInWaiting;
      } else {
        next.signInWaiting = true;
      }
      break;
    case 'waiting':
      // Its bank's pause before its sign-in; its first `phase` event moves it on (DECISIONS #103).
      next.phase = 'waiting';
      delete next.signInWaiting;
      // The worker writes the line right before it sleeps, so the pause ends `waitMs` after the
      // server read it: /sync counts down to this (DECISIONS #105). The line is parsed JSON, cast
      // unchecked, so only a real, non-negative length is stamped; anything else clears an
      // earlier pause's end rather than keeping it.
      if (isPauseLength(event.waitMs) && receivedAt !== undefined) {
        next.waitUntil = receivedAt + event.waitMs;
      } else {
        delete next.waitUntil;
      }
      break;
    case 'account-error':
      next.phase = 'error';
      delete next.signInWaiting;
      next.error = { type: event.errorType ?? 'unknown', message: event.message ?? '' };
      break;
    case 'account-done':
      next.phase = 'done';
      delete next.signInWaiting;
      break;
    default:
      break; // 'counts' / 'session' only merge the fields above
  }
  return next;
}

/**
 * Apply one `SyncEvent`, returning a NEW state (never mutates `state`). `opts.receivedAt` is the
 * server's clock (ms) when the line arrived; only a `waiting` event uses it, to stamp its
 * account's `waitUntil`. Without it nothing is stamped. An options object, not a bare number, so
 * passing the reducer point-free to `reduce` (which would hand it the index) does not compile.
 *
 * A `cancelled` event is addressed to a single account (whichever was about
 * to run next) but the CLI stops emitting anything further after it, so
 * every OTHER still-`queued`/in-flight account never gets its own terminal
 * event. This folds cancellation through ALL non-terminal accounts (leaving
 * already-`done`/`error` accounts untouched) so none of them spin forever in
 * the UI, then marks the job `cancelled`.
 */
export function applyEvent(
  state: JobState,
  event: SyncEvent,
  opts: { receivedAt?: number } = {}
): JobState {
  // The job's verdict is final once it has one: a cancel and a job error each keep the status
  // they set, so a repeat, a late line or the other kind of verdict never changes it.
  const settled = state.status === 'cancelled' || state.error !== undefined;

  if (event.type === 'job-error') {
    // The job failed as a whole (a config file it cannot use, credentials not loaded). Every
    // account that had not finished carries the same error, so a per-account consumer reads
    // it too; a job with no accounts yet carries it only here. Idempotent: a second job error
    // (or one after a cancel) changes nothing.
    if (settled) return state;
    const error = { type: event.errorType ?? 'unknown', message: event.message ?? '' };
    const accounts = state.accounts.map((a) =>
      isTerminal(a.phase) ? a : { ...a, phase: 'error' as const, error }
    );
    return { ...state, accounts, status: 'error', error };
  }

  if (event.type === 'cancelled') {
    if (state.error !== undefined) return state;
    const accounts = state.accounts.map((a) =>
      isTerminal(a.phase)
        ? a
        : {
            ...a,
            phase: 'error' as const,
            error: { type: 'unknown' as const, message: 'Cancelled before this account finished' },
          }
    );
    return { ...state, accounts, status: 'cancelled' };
  }

  const idx = state.accounts.findIndex((a) => a.accountId === event.accountId);
  if (idx === -1 && event.type !== 'all-done') {
    return state; // event for an account we don't track → ignore
  }

  let accounts = state.accounts;
  if (idx !== -1) {
    const updated = updateAccount(state.accounts[idx]!, event, opts.receivedAt);
    accounts = state.accounts.map((a, i) => (i === idx ? updated : a));
  }

  let status = state.status;
  if (!settled) {
    if (event.type === 'all-done') {
      status = 'done';
    } else {
      const allTerminal = accounts.length > 0 && accounts.every((a) => isTerminal(a.phase));
      status = allTerminal ? 'done' : 'running';
    }
  }

  return { ...state, accounts, status };
}
