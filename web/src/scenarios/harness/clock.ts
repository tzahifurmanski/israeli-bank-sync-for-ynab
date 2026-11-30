/**
 * Clock control for the cross-layer scenario suite.
 *
 * Session ids + `createdAt` are wall-clock (`generateSessionId`,
 * `src/sync/session-writer.ts`, fed via `run-account-sync.ts`'s injected `deps.now`), so a
 * scenario that runs `sync()` more than once needs a pinned, steppable clock or two syncs in
 * the same SECOND overwrite the same session file (seconds-granular; it was
 * minute-granular before). `pinClock()` fakes ONLY `Date` (not timers — nothing in the
 * scenario suite uses `setTimeout`/intervals for real work), matching the
 * precedent in `web/src/lib/sync-jobs.test.ts`.
 */
import { vi } from 'vitest';

/** The scenario suite's fixed "now". Every derived constant in the harness is relative to this. */
export const T0 = '2026-06-01T09:00:00.000Z';

/** Fake `Date` (and `Date.now`) pinned at `iso` (default `T0`). Does NOT fake timers. */
export function pinClock(iso: string = T0): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/** Advance the pinned clock by `n` minutes. */
export function advanceMinutes(n: number): void {
  vi.setSystemTime(new Date(Date.now() + n * 60_000));
}

/** Release the pinned clock — call in `afterEach`. */
export function unpinClock(): void {
  vi.useRealTimers();
}
