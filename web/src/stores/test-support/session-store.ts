import { vi } from 'vitest';
import { useSessionStore } from '../session-store';

/**
 * Shared test-support for `useSessionStore` (review-batch B3 cleanup): the RESET literal and
 * the PATCH-recording `fetch` stub were copy-pasted across `session-store.single.test.ts`,
 * `.propagation.test.ts`, `.transfer-heal.test.ts`, and `use-category-propagation.test.ts` —
 * and two of those copies had already drifted apart (one reset `loading`/`transferAccounts`,
 * the other didn't). `session-store.review.test.ts` keeps its own `stubFetch` (a GET+PATCH
 * superset returning `{patches}`, not an array) — folding it into this shape would change its
 * call sites, so it is deliberately left alone.
 */

/**
 * The store's real initial state, captured ONCE at module load — before any test has had a
 * chance to mutate it. `resetSessionStore()` replaces (never merges) the live store with this
 * snapshot, so a `SessionState` field added later is reset automatically instead of needing a
 * hand-maintained literal to grow in lockstep. Safe: every store action replaces its `Set`s/
 * objects wholesale (see `toggleRowSelection`, `flipRows`, etc.) rather than mutating
 * them in place, so this captured snapshot can never itself be corrupted by a test run.
 */
const initialState = useSessionStore.getState();

/** Reset the real Zustand store to its pristine initial state (full REPLACE, not a merge). */
export function resetSessionStore(): void {
  useSessionStore.setState(initialState, true);
}

export interface RecordedPatch<T = Record<string, unknown>> {
  url: string;
  body: T;
}

/**
 * Stub `global.fetch`, recording every PATCH request's url + parsed JSON body. One shape
 * replaces both the single-row `stubPatchFetch` and the bulk `stubBulkFetch` this module
 * absorbs: every caller always answers `ok: true` here (a bulk action reads `res.ok`/`res.status`
 * only — never the body, see `runBulk`/`patchBulk` in `session-store.ts` — so one fixed `{}`
 * response body serves every caller; a test that needs a FAILING bulk PATCH stubs `global.fetch`
 * itself, or uses `stubDeferredBulk` below when it also needs to control WHEN the PATCH
 * resolves — see the bulk-failure tests in `session-store.single.test.ts` / `session-store.review.test.ts`).
 * Pass the expected body shape as the type param, e.g.
 * `stubFetch<{action: string; rowIds?: string[]}>()` for a bulk-PATCH call site.
 */
export function stubFetch<T = Record<string, unknown>>(): RecordedPatch<T>[] {
  const patches: RecordedPatch<T>[] = [];
  global.fetch = vi.fn((input: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PATCH') {
      patches.push({ url: String(input), body: JSON.parse(init.body ?? '{}') as T });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return patches;
}

/** Stub `global.fetch` with a bare spy that resolves nothing meaningful — for a "this action
 *  must not touch the network at all" assertion (`expect(stubNoFetch()).not.toHaveBeenCalled()`). */
export function stubNoFetch(): ReturnType<typeof vi.fn> {
  const spy = vi.fn();
  global.fetch = spy;
  return spy;
}

/**
 * Stub `global.fetch` so every bulk PATCH hangs until `settle()` is called, while every other
 * request resolves 200 immediately — for tests that need a single-row `updateTransaction` to
 * land WHILE a bulk PATCH is in flight (the "row-scoped revert against live state" pair).
 */
export function stubDeferredBulk(): { settle: (res: Partial<Response>) => void } {
  let resolveBulk!: (res: Response) => void;
  global.fetch = vi.fn((input: unknown) => {
    if (String(input).endsWith('/transaction/bulk')) {
      return new Promise<Response>((resolve) => {
        resolveBulk = resolve;
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    } as unknown as Response);
  });
  return {
    settle: (res) => resolveBulk(res as Response),
  };
}
