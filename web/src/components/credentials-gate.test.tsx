// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { CredentialsGate } from './credentials-gate';
import type { CredentialStatusProjection } from '@/lib/credentials';
import { useDemoMode } from '@/lib/demo-context';

/** A manually-resolvable promise, for holding a stubbed fetch open until a test releases it. */
function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Stubs `fetch` for the three `/api/credentials/*` endpoints. `/status` normally returns
 * whatever `current` holds — tests mutate it via `setStatus` to simulate the server-side
 * effect of a reload/persist succeeding, rather than relying on brittle call-count ordering
 * against the component's background poll.
 *
 * `holdNextStatusFetch` additionally lets a test hang the NEXT `/status` response open until
 * it calls the returned `release` — needed to prove coalescing, which only matters while a
 * fetch is genuinely still in flight (a stub that always resolves immediately can never
 * produce that window).
 */
function stubFetch() {
  const calls: string[] = [];
  let current: CredentialStatusProjection = { status: 'unloaded' };
  let heldStatus: {
    promise: Promise<CredentialStatusProjection>;
    resolve: (v: CredentialStatusProjection) => void;
  } | null = null;
  let heldPost: { promise: Promise<unknown>; resolve: (v: unknown) => void } | null = null;
  let outstandingStatusFetches = 0;
  let maxOutstandingStatusFetches = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/api/setup') {
        return {
          ok: true,
          json: async () => ({ results: [{ name: 'Node.js', status: 'ok', detail: 'Ready.' }] }),
        };
      }
      if (url.endsWith('/api/credentials/status')) {
        outstandingStatusFetches += 1;
        maxOutstandingStatusFetches = Math.max(
          maxOutstandingStatusFetches,
          outstandingStatusFetches
        );
        try {
          let body: CredentialStatusProjection;
          if (heldStatus) {
            const held = heldStatus;
            heldStatus = null;
            body = await held.promise;
          } else {
            body = current;
          }
          return { ok: true, json: async () => body } as unknown as Response;
        } finally {
          outstandingStatusFetches -= 1;
        }
      }
      if (url.endsWith('/api/credentials/reload') || url.endsWith('/api/credentials/persist')) {
        if (heldPost) {
          const held = heldPost;
          heldPost = null;
          const body = await held.promise;
          return { ok: true, json: async () => body } as unknown as Response;
        }
        return { ok: true, json: async () => ({}) } as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    })
  );

  return {
    calls,
    setStatus: (s: CredentialStatusProjection) => (current = s),
    statusCallCount: () => calls.filter((c) => c.endsWith('/api/credentials/status')).length,
    maxOutstandingStatusFetches: () => maxOutstandingStatusFetches,
    holdNextStatusFetch: () => {
      const deferred = createDeferred<CredentialStatusProjection>();
      heldStatus = deferred;
      return { release: (body: CredentialStatusProjection) => deferred.resolve(body) };
    },
    /** Holds the NEXT reload/persist POST open — for tests that need to control exactly when
     * that POST resolves relative to a held /status read (e.g. to land two callers'
     * continuations in the same microtask burst). */
    holdNextPostFetch: () => {
      const deferred = createDeferred<unknown>();
      heldPost = deferred;
      return { release: (body: unknown = {}) => deferred.resolve(body) };
    },
  };
}

/**
 * Fires `window focus` inside a `waitFor` retry loop until one attempt actually lands on an
 * attached listener (the focus listener is added by a passive `useEffect` that runs
 * asynchronously after commit, so a single `fireEvent` right after the commit can race ahead
 * of it and hit nothing — the cause of the flake fixed below). Used both to prove the listener
 * eventually attaches, and — when a `/status` fetch has been armed to hold via
 * `holdNextStatusFetch` — to reliably trigger exactly that held fetch via the first focus that
 * actually lands, since a single un-retried `fireEvent` could land before the listener exists
 * and silently produce no fetch at all.
 */
async function waitForFocusRefetch(statusCallCount: () => number, expectedCalls: number) {
  await waitFor(() => {
    fireEvent(window, new Event('focus'));
    expect(statusCallCount()).toBe(expectedCalls);
  });
}

/**
 * Arms the next `/status` fetch to hold, then triggers it with the first focus that lands on
 * an attached listener. Returns the held fetch and the `/status` call count before it.
 */
async function armHeldStatusFetch(
  stub: Pick<ReturnType<typeof stubFetch>, 'holdNextStatusFetch' | 'statusCallCount'>
) {
  const held = stub.holdNextStatusFetch();
  const beforeHold = stub.statusCallCount();
  await waitForFocusRefetch(stub.statusCallCount, beforeHold + 1);
  return { held, beforeHold };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function DemoProbe() {
  return <div>{useDemoMode() ? 'probe: demo' : 'probe: real'}</div>;
}

describe('CredentialsGate', () => {
  it('shares the status route demo flag with its children', async () => {
    const { setStatus } = stubFetch();
    setStatus({ status: 'ready', demo: true });
    render(
      <CredentialsGate>
        <DemoProbe />
      </CredentialsGate>
    );
    expect(await screen.findByText('probe: demo')).toBeInTheDocument();
  });

  it('tells its children it is not a demo when the status carries no flag', async () => {
    const { setStatus } = stubFetch();
    setStatus({ status: 'ready' });
    render(
      <CredentialsGate>
        <DemoProbe />
      </CredentialsGate>
    );
    expect(await screen.findByText('probe: real')).toBeInTheDocument();
  });

  it('renders children once status is ready — no overlay', async () => {
    const { setStatus } = stubFetch();
    setStatus({ status: 'ready' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(await screen.findByText('App Content')).toBeInTheDocument();
    expect(screen.queryByText(/Connecting to 1Password/)).not.toBeInTheDocument();
  });

  it('shows a lightweight overlay while unloaded/loading, blocking children', async () => {
    stubFetch(); // default 'unloaded'

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(await screen.findByText('Connecting to 1Password…')).toBeInTheDocument();
    expect(screen.queryByText('App Content')).not.toBeInTheDocument();
    expect(screen.queryByText('data/logs/events.jsonl')).toBeNull(); // only on an error
  });

  it('allows setup checks when credentials failed while keeping the app gated', async () => {
    const { calls, setStatus } = stubFetch();
    setStatus({ status: 'error', errorKind: 'read' });
    render(<CredentialsGate>App Content</CredentialsGate>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open setup' }));
    expect(await screen.findByText(/Node.js: Ready/)).toBeInTheDocument();
    expect(screen.queryByText('App Content')).toBeNull();
    expect(calls).not.toContain('POST /api/credentials/reload');
    fireEvent.click(screen.getByRole('button', { name: 'Back to sign-in' }));
    expect(screen.getByRole('button', { name: 'Open setup' })).toBeInTheDocument();
  });

  it('shows a blocking overlay with the "read" headline + redacted message on error, and retries via POST reload', async () => {
    const { calls, setStatus } = stubFetch();
    setStatus({
      status: 'error',
      errorKind: 'read',
      errorMessage: 'op is locked',
      logFile: 'data/logs/events.jsonl',
    });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(
      await screen.findByText('1Password is locked, or a login could not be read')
    ).toBeInTheDocument();
    expect(screen.getByText('op is locked')).toBeInTheDocument();
    expect(screen.getByText('data/logs/events.jsonl')).toBeInTheDocument(); // DECISIONS #125
    expect(screen.queryByText('App Content')).not.toBeInTheDocument();

    // Simulate the server-side effect of a successful reload, then click retry.
    setStatus({ status: 'ready' });
    fireEvent.click(screen.getByRole('button', { name: /Unlock 1Password & Retry/ }));

    expect(await screen.findByText('App Content')).toBeInTheDocument();
    expect(calls).toContain('POST /api/credentials/reload');
  });

  it('shows the "parse" headline for a damaged token item', async () => {
    const { setStatus } = stubFetch();
    setStatus({ status: 'error', errorKind: 'parse', errorMessage: 'banks is not an object' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(
      await screen.findByText('The saved OneZero token could not be read')
    ).toBeInTheDocument();
    // The status named no log file (logging off or failing): no hint at one.
    expect(screen.queryByText(/Details are in/)).toBeNull();
  });

  it('shows the "config" headline, and a button that does not blame 1Password', async () => {
    const { calls, setStatus } = stubFetch();
    setStatus({ status: 'error', errorKind: 'config', errorMessage: 'config/accounts.json: x' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(await screen.findByText('config/accounts.json needs a fix')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unlock 1Password/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls).toContain('POST /api/credentials/reload'));
  });

  it('shows a non-blocking dirty banner (children still render) with a working "Retry save" button', async () => {
    const { calls, setStatus } = stubFetch();
    setStatus({ status: 'ready', dirty: true, pendingPersistError: 'op write failed' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    expect(
      await screen.findByText('A credential change is not yet saved to 1Password.')
    ).toBeInTheDocument();
    expect(screen.getByText('App Content')).toBeInTheDocument();

    // Simulate the server-side effect of a successful persist, then click retry.
    setStatus({ status: 'ready' });
    fireEvent.click(screen.getByRole('button', { name: /Retry save/ }));

    await waitFor(() =>
      expect(
        screen.queryByText('A credential change is not yet saved to 1Password.')
      ).not.toBeInTheDocument()
    );
    expect(calls).toContain('POST /api/credentials/persist');
  });

  it('coalesces a focus refetch requested during an in-flight fetch, instead of dropping it', async () => {
    const { setStatus, statusCallCount, holdNextStatusFetch } = stubFetch();
    setStatus({ status: 'ready' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );
    await screen.findByText('App Content');

    // Arm a hold, then fire focus (retrying past the listener-attach race) so that exact
    // focus is the one that dispatches — and holds open — a /status fetch.
    const { held, beforeHold } = await armHeldStatusFetch({
      holdNextStatusFetch,
      statusCallCount,
    });

    // A second focus lands while that fetch is still outstanding — this must coalesce, not
    // drop, under the fix.
    fireEvent(window, new Event('focus'));

    // The server-side state changes AFTER the in-flight fetch was already sent.
    setStatus({ status: 'ready', dirty: true });
    // Release the held fetch with the OLD (not dirty) snapshot it actually captured — the
    // coalesced call, not this one, is what must see the dirty flip.
    held.release({ status: 'ready' });

    await waitFor(() => expect(statusCallCount()).toBeGreaterThan(beforeHold + 1));
    expect(
      await screen.findByText('A credential change is not yet saved to 1Password.')
    ).toBeInTheDocument();
  });

  it('coalesces a burst of focus events into at most one extra fetch, never two in flight at once', async () => {
    const { setStatus, statusCallCount, maxOutstandingStatusFetches, holdNextStatusFetch } =
      stubFetch();
    setStatus({ status: 'ready' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );
    await screen.findByText('App Content');

    const { held, beforeHold } = await armHeldStatusFetch({
      holdNextStatusFetch,
      statusCallCount,
    });

    // Three more focus events land while that one fetch is still held.
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('focus'));

    // None of the three should have started a second real fetch while the first is still
    // outstanding — true both when the fix coalesces them and (vacuously) when the current
    // code drops them, so this alone doesn't prove the fix; the assertion below does.
    expect(statusCallCount()).toBe(beforeHold + 1);

    held.release({ status: 'ready' });

    // Exactly ONE extra fetch results from the whole burst of three — never zero (dropped)
    // and never three (one per focus event).
    await waitFor(() => expect(statusCallCount()).toBe(beforeHold + 2));
    // Give any incorrect *extra* fetch a chance to fire before asserting the ceiling.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusCallCount()).toBe(beforeHold + 2);
    expect(maxOutstandingStatusFetches()).toBe(1);
  });

  it('the periodic poll tick skips while a read is already in flight, instead of piling an immediate follow-up on it', async () => {
    // The fast NOT-ready poll (POLL_MS in credentials-gate.tsx — 1500ms, not exported so
    // mirrored here) is used because its short period makes several ticks land quickly under
    // fake timers; the same pollTick guard also covers the slow 45s ready-poll.
    const POLL_MS = 1500;
    vi.useFakeTimers();
    try {
      const { statusCallCount, holdNextStatusFetch } = stubFetch();
      // Stays 'unloaded' (the stub's default) — not ready.

      render(
        <CredentialsGate>
          <div>App Content</div>
        </CredentialsGate>
      );

      // Let the initial (unheld) mount fetch resolve before arming anything.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const beforeHold = statusCallCount();

      // Arm a hold, then advance one tick to dispatch (and hold) that poll's read.
      const held = holdNextStatusFetch();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS);
      });
      expect(statusCallCount()).toBe(beforeHold + 1);

      // Let several MORE ticks land while that read is still outstanding.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS * 3);
      });

      // None of those ticks may have started a second fetch — a periodic tick that lands
      // during an in-flight read must be SKIPPED, not coalesced into an immediate follow-up
      // (unlike focus/Retry/Persist, which still should coalesce — the next tick is coming
      // anyway, so piling an immediate second read on a slow one would just be back-to-back
      // reads for no reason).
      expect(statusCallCount()).toBe(beforeHold + 1);

      held.release({ status: 'unloaded' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Still no fetch immediately after release — a piled-up tick would have started one
      // right here, before the next tick is even due.
      expect(statusCallCount()).toBe(beforeHold + 1);

      // Only the NEXT genuine tick starts a new read — this is a deferral to that tick, not a
      // permanent block.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS);
      });
      expect(statusCallCount()).toBe(beforeHold + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces the retry-save refresh so it reflects the post-persist state, not a stale in-flight poll', async () => {
    const { calls, setStatus, statusCallCount, holdNextStatusFetch } = stubFetch();
    setStatus({ status: 'ready', dirty: true, pendingPersistError: 'op write failed' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );
    expect(
      await screen.findByText('A credential change is not yet saved to 1Password.')
    ).toBeInTheDocument();

    // Hold a /status fetch open (simulating a background poll in flight) at the moment of
    // the click below.
    const { held, beforeHold } = await armHeldStatusFetch({
      holdNextStatusFetch,
      statusCallCount,
    });

    // The persist succeeds server-side...
    setStatus({ status: 'ready', dirty: false });
    // ...and the user clicks Retry save WHILE that poll's /status fetch is still held.
    fireEvent.click(screen.getByRole('button', { name: /Retry save/ }));

    // Flush the POST (never held, resolves on its own) and let handlePersist's own
    // `await refresh()` call reach its in-flight guard. A real macrotask tick is enough:
    // the held /status fetch cannot resolve on its own (only `held.release` below unblocks
    // it), so nothing else can progress meanwhile — there's no threshold being raced here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toContain('POST /api/credentials/persist');

    // Pin that the retry's own refresh() call JOINED the held read instead of starting a
    // fresh one of its own — if it had, the count would already be beforeHold + 2 here, before
    // the held fetch is even released below.
    expect(statusCallCount()).toBe(beforeHold + 1);

    // Release the poll's fetch with the STALE (still-dirty) snapshot it actually captured
    // before the persist landed.
    held.release({ status: 'ready', dirty: true });

    // A further /status fetch must happen, and it — not the stale one above — is what the
    // UI ends up reflecting.
    await waitFor(() => expect(statusCallCount()).toBeGreaterThan(beforeHold + 1));
    await waitFor(() =>
      expect(
        screen.queryByText('A credential change is not yet saved to 1Password.')
      ).not.toBeInTheDocument()
    );
  });

  // Regression test for a bug found in code review of the coalescing fix itself: the loop
  // inside refresh() decides to stop (reads `pending` as false) in one microtask, but used
  // to clear `inFlightRef` only in a LATER `.finally` microtask. A caller whose own
  // continuation (handlePersist's `await refresh()`, resuming after its POST) lands in that
  // gap would see a stale-but-still-truthy `inFlightRef`, set `pending` (which nothing would
  // ever check again, since the loop had already decided to stop) and be handed a promise
  // that had ALREADY resolved on a read that started before its own call — so the banner
  // would stay stuck on the pre-persist state — and leave `pending` stuck `true` forever,
  // making the NEXT unrelated refresh() wastefully fetch twice.
  //
  // The gap is exactly ONE microtask position wide, and where it falls depends on the
  // combined await-chain depth of fetchStatus(), this stub, and handlePersist — not a
  // documented guarantee, and liable to shift by a hop with an unrelated change elsewhere.
  // A single pinned offset could silently drift off that position (landing early looks like
  // an ordinary pending coalesce; landing late looks like a fresh run() — either way this
  // test would stay green for the wrong reason). So instead of pinning one offset, sweep a
  // small range: the assertions are identical for every offset, and whichever one currently
  // lands in the gap is what proves the fix.
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
    'does not drop a refresh() landing in the gap between the loop deciding to stop and the ref actually clearing (POST released after %i microtask(s))',
    async (n) => {
      const { calls, setStatus, statusCallCount, holdNextStatusFetch, holdNextPostFetch } =
        stubFetch();
      setStatus({ status: 'ready', dirty: true });

      render(
        <CredentialsGate>
          <div>App Content</div>
        </CredentialsGate>
      );
      await screen.findByText('A credential change is not yet saved to 1Password.');

      // Hold a focus-triggered poll open — this is the run() loop whose single (so far)
      // iteration will decide to stop once released, since nothing has set `pending` yet.
      const { held: heldStatus, beforeHold } = await armHeldStatusFetch({
        holdNextStatusFetch,
        statusCallCount,
      });

      // Hold the persist POST too, so its resolution — and therefore handlePersist's own
      // `await refresh()` call — can be timed relative to the poll's resolution below,
      // instead of racing an uncontrolled real fetch.
      const heldPost = holdNextPostFetch();
      fireEvent.click(screen.getByRole('button', { name: /Retry save/ }));
      await waitFor(() => expect(calls).toContain('POST /api/credentials/persist'));

      // The persist succeeds server-side...
      setStatus({ status: 'ready', dirty: false });

      // Release the poll first, then let `n` microtask turns elapse before releasing the
      // POST — sweeping `n` across the test cases is what finds the narrow gap above.
      heldStatus.release({ status: 'ready', dirty: true });
      for (let i = 0; i < n; i++) await Promise.resolve();
      heldPost.release({});

      // The UI must end up reflecting the post-persist state, not stuck on the stale read
      // the poll's held fetch resolved with.
      await waitFor(() => expect(statusCallCount()).toBeGreaterThan(beforeHold + 1));
      await waitFor(() =>
        expect(
          screen.queryByText('A credential change is not yet saved to 1Password.')
        ).not.toBeInTheDocument()
      );

      // And `pending` must not be left stuck true: a later, unrelated refresh makes exactly
      // ONE fetch, never two.
      const afterCoalesce = statusCallCount();
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(statusCallCount()).toBe(afterCoalesce + 1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(statusCallCount()).toBe(afterCoalesce + 1);
    }
  );

  it('re-fetches status on window focus while ready, so a later dirty flip is not missed', async () => {
    const { setStatus, statusCallCount } = stubFetch();
    setStatus({ status: 'ready' });

    render(
      <CredentialsGate>
        <div>App Content</div>
      </CredentialsGate>
    );

    await screen.findByText('App Content');
    const statusCallsBefore = statusCallCount();

    // The focus listener is added by a passive `useEffect` keyed on `status === 'ready'`,
    // which React runs asynchronously after the commit that `findByText` above resolved on —
    // so a single `fireEvent(focus)` right here can race ahead of it and land on no listener
    // at all (measured: reproduced 3/1,100 local runs, always with no listener registered and
    // no fetch in flight at the moment of the lone fireEvent). Firing INSIDE the `waitFor`
    // retry, instead of once before it, can't race the effect: it keeps re-firing focus until
    // one attempt actually lands on an attached listener and produces a new /status call.
    await waitFor(() => {
      fireEvent(window, new Event('focus'));
      expect(statusCallCount()).toBeGreaterThan(statusCallsBefore);
    });
  });
});
