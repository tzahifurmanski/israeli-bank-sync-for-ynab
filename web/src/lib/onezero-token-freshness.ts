/**
 * Which stored OneZero tokens a sync may log in with.
 *
 * Since DECISIONS #94 the OTP verify route stores OneZero's long-lived `idToken` (a JWT
 * whose payload says `tokenType: 'idToken'`, about ten years). Patch hunk 4's login reuses
 * it with `/sessions/token`, so it is REUSABLE: every sync may log in with it, from boot on,
 * and nothing is spent.
 *
 * Anything else is a legacy single-use OTP token (stored before #94, or saved when the
 * exchange for an `idToken` failed). DECISIONS #66 measured that one: it logs in once and
 * the same token two seconds later gets `ErrorInvalidToken`. For those this registry still
 * lets `startSyncJob` skip the doomed second login: the verify route marks the item fresh,
 * and starting a sync that will log in takes (spends) it. A single-use token loaded from
 * 1Password at boot is presumed spent — we cannot know whether it already logged in — so the
 * first OneZero sync after a restart asks for a code. In-memory only, on purpose: recording
 * "spent" in 1Password would cost a write to the token item on every sync.
 *
 * globalThis-backed for the same reason as `sync-jobs.ts`'s registry: `next dev` loads a
 * separate module instance per route bundle, and the verify route and the sync route must
 * see one registry.
 */
import { isOneZeroIdToken } from '@sync/onezero-otp';

const globalForFreshness = globalThis as typeof globalThis & {
  __oneZeroFreshTokens?: Set<string>;
};

function freshItems(): Set<string> {
  globalForFreshness.__oneZeroFreshTokens ??= new Set<string>();
  return globalForFreshness.__oneZeroFreshTokens;
}

/** A new single-use token for `itemName` was just saved (OTP verify) — it has not logged in yet. */
export function markOneZeroTokenFresh(itemName: string): void {
  freshItems().add(itemName);
}

/**
 * May a sync log in with `storedToken`, `itemName`'s current token? The ONE rule:
 * - `reusable`: an `idToken`; every login may use it, nothing is spent.
 * - `fresh`: a single-use token that has not logged in yet.
 * - `spent`: a single-use token that already logged in (or was loaded at boot); the login
 *   would be refused, so the caller must not attempt it.
 */
export type OneZeroTokenState = 'reusable' | 'fresh' | 'spent';

export function oneZeroTokenState(
  itemName: string,
  storedToken: string | undefined
): OneZeroTokenState {
  if (isOneZeroIdToken(storedToken)) return 'reusable';
  return freshItems().has(itemName) ? 'fresh' : 'spent';
}

/** What claiming a token did: a `fresh` one is `taken` (give it back if the worker never starts). */
export type OneZeroTokenUse = 'reusable' | 'taken' | 'spent';

/** Claim `itemName`'s token (`storedToken`) for a sync that is about to log in. */
export function takeOneZeroToken(
  itemName: string,
  storedToken: string | undefined
): OneZeroTokenUse {
  const state = oneZeroTokenState(itemName, storedToken);
  if (state !== 'fresh') return state;
  freshItems().delete(itemName);
  return 'taken';
}

/** Test-only: forget every fresh token. */
export function __resetOneZeroTokenFreshnessForTests(): void {
  freshItems().clear();
}
