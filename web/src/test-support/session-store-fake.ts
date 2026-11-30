import { vi } from 'vitest';
import type { SyncSession } from '@sync/types';

/**
 * The mutable holders a route test file's `vi.hoisted(() => ({...}))` block declares — `session`
 * is the fixture the test sets before each call; `saved` records the last write for assertions.
 */
export interface SessionStoreFakeMocks {
  session: SyncSession | null;
  saved: SyncSession | null;
  /**
   * When set, `mutateSession` throws this instead of running its callback — for a test that
   * needs to prove a route's catch-all maps an arbitrary (non-`ApiError`) failure to its
   * generic fallback rather than echoing the raw message. Checked after the
   * `mocks.session` ENOENT check, so a session must still be present for this to fire — it
   * simulates a failure INSIDE mutation (a write error, an upstream throw), not a missing file.
   */
  throwOnMutate?: Error | undefined;
  /**
   * Optional call-order log. When set, `mutateSession` pushes `'write'` onto it at the
   * exact moment it would persist the session — i.e. after the callback resolves without calling
   * `ctx.skipWrite()`, mirroring where the real `mutateSession` calls `writeSyncSession`. A test
   * file whose own mocks (e.g. `captureAliases`/`captureDecisions`) push their own names onto the
   * SAME array can then assert an ordering — a durable write happens before anything downstream
   * of it runs — that a plain "was it called" assertion can't distinguish from "was it called in
   * the right order".
   */
  calls?: string[];
  /**
   * When set, thrown AFTER the callback resolves (write === true) — simulating `writeSyncSession`
   * itself failing (disk full, EIO). The callback's own mutations are still visible on
   * `mocks.session` (it was mutated in place, same object), but `mocks.saved` is never set and
   * `'write'` is never pushed onto `mocks.calls` — the save did not durably happen. Ignored when
   * the callback called `ctx.skipWrite()` (no write was attempted), matching the real
   * `mutateSession`'s `if (write) await writeSyncSession(...)` guard.
   */
  throwOnWrite?: Error | undefined;
}

/** The `ctx` a `mutateSession` callback receives — mirrors `MutateContext` in `session-store.ts`. */
export interface SessionStoreFakeCtx {
  skipWrite(): void;
}

/**
 * Shared `vi.mock('@/lib/session-store', ...)` fake for a mutating-route test file.
 *
 * Previously this was three byte-identical copies (`close`, `import`, `transaction/bulk`
 * `route.test.ts`) — a fourth mutating route would have been a fourth copy, and each one
 * independently risked drifting from the real `mutateSession` contract (e.g. the `import` copy
 * once cast away a null `mocks.session` instead of throwing ENOENT, letting a "session not
 * found" test silently 500 instead of 404 — see the review that produced this file).
 *
 * `loadSession` and `mutateSession` both throw `new Error('ENOENT: no such file')` when
 * `mocks.session` is null, matching the real `session-store.ts` (a missing session surfaces as
 * ENOENT, which every route's catch block maps to a 404). `mutateSession` runs `fn` against
 * `mocks.session` with a `skipWrite` ctx and records the write into `mocks.saved` only when the
 * callback didn't call it — same "read → mutate → write, one critical section" shape as the
 * real thing, minus the lock and the disk (a test file that needs to prove the LOCK itself
 * wants `web/src/lib/session-store.lock.test.ts`'s real-fs approach instead, not this fake).
 *
 * Usage: `vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks))`, where `mocks` is
 * the calling file's own `vi.hoisted` holder. Safe to import normally (not via `vi.hoisted`) —
 * this module never imports `@/lib/session-store` itself, so it isn't affected by the very mock
 * it's building.
 */
export function createSessionStoreFake(mocks: SessionStoreFakeMocks) {
  return {
    // The background retention prune (DECISIONS #125): a spy, so a route test can see it asked.
    scheduleSessionPrune: vi.fn(),
    loadSession: vi.fn((): SyncSession => {
      if (!mocks.session) throw new Error('ENOENT: no such file');
      return mocks.session;
    }),
    mutateSession: vi.fn(
      async (_id: string, fn: (s: SyncSession, ctx: SessionStoreFakeCtx) => Promise<unknown>) => {
        if (!mocks.session) throw new Error('ENOENT: no such file');
        if (mocks.throwOnMutate) throw mocks.throwOnMutate;
        let write = true;
        const result = await fn(mocks.session, {
          skipWrite: () => {
            write = false;
          },
        });
        if (write) {
          if (mocks.throwOnWrite) throw mocks.throwOnWrite;
          mocks.calls?.push('write');
          mocks.saved = mocks.session;
        }
        return result;
      }
    ),
  };
}
