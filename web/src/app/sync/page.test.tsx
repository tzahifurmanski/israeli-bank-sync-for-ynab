// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { useJourneyStore } from '@/stores/journey-store';
import type { CancelOutcome, RealRunnerDeps, SyncRunner } from '@/lib/sync-runner';
import SyncPage from './page';

const nav = vi.hoisted(() => ({
  replace: vi.fn(),
  params: new URLSearchParams(),
  createRunner: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => nav.params,
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));
vi.mock('@/lib/sync-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sync-runner')>();
  return { ...actual, createRealSyncRunner: nav.createRunner };
});

const idleRunner: SyncRunner = {
  start(plan, { onProgress }) {
    onProgress({
      statuses: plan.map(() => ({ phase: 'queued', stepIdx: -1, fetched: 0 })),
      overall: 0,
    });
    return () => Promise.resolve('cancelled');
  },
};

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_REAL_SYNC', '1');
  nav.createRunner.mockReset();
  nav.createRunner.mockReturnValue(idleRunner);
  useJourneyStore
    .getState()
    .setSyncPlan(
      [{ acct: 'a', name: 'Acct A', provider: 'max', fetched: 0, matched: 0, neu: 0, pending: 0 }],
      ['a']
    );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  nav.params = new URLSearchParams();
  useJourneyStore.getState().clearSync();
});

describe('/sync page: what a cancel says', () => {
  /** Confirm "Stop sync" over a runner whose cancel ends as `outcome` says. */
  function cancelWith(outcome: Promise<CancelOutcome>): void {
    vi.mocked(toast).mockClear();
    vi.mocked(toast.error).mockClear();
    nav.replace.mockClear();
    nav.createRunner.mockReturnValue({
      start: (...args: Parameters<SyncRunner['start']>) => {
        void idleRunner.start(...args);
        return () => outcome;
      },
    });
    render(<SyncPage />);
    fireEvent.click(screen.getByRole('button', { name: /^cancel (sync|check)/i }));
    fireEvent.click(screen.getByRole('button', { name: /^stop /i }));
  }

  it('leaves at once, and claims nothing until the server has answered', async () => {
    let answer: (outcome: CancelOutcome) => void = () => {};
    cancelWith(new Promise((resolve) => (answer = resolve)));
    expect(nav.replace).toHaveBeenCalledWith('/');
    await Promise.resolve();
    expect(toast).not.toHaveBeenCalled();

    answer('cancelled');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Sync cancelled', expect.anything()));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a cancel the server did not confirm is an error, never "Sync cancelled"', async () => {
    cancelWith(Promise.resolve('failed'));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('The sync may still be running', expect.anything())
    );
    expect(toast).not.toHaveBeenCalled();
  });

  it('a job that was already over is said to be, in the words of a check', async () => {
    nav.params = new URLSearchParams('kind=check');
    cancelWith(Promise.resolve('finished'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith('The check was already over', expect.anything())
    );
  });
});

describe('/sync page', () => {
  it('with ?kind=check titles itself "Checking balances" and builds a check runner', () => {
    nav.params = new URLSearchParams('kind=check');
    render(<SyncPage />);
    expect(screen.getByText('Checking balances')).toBeInTheDocument();
    expect(nav.createRunner).toHaveBeenCalledWith(expect.objectContaining({ kind: 'check' }));
  });

  it('without a kind it stays a sync', () => {
    render(<SyncPage />);
    expect(screen.getByText('Syncing')).toBeInTheDocument();
    expect(screen.queryByText('Checking balances')).toBeNull();
    expect(nav.createRunner).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sync' }));
  });

  it('with ?job= attaches read-only without a local plan and never redirects or POSTs a start', async () => {
    useJourneyStore.getState().clearSync();
    nav.replace.mockClear();
    nav.params = new URLSearchParams('job=job-42');
    const fetchSpy = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            jobId: 'job-42',
            status: 'error',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'auth', message: 'Invalid credentials' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );
    vi.stubGlobal('fetch', fetchSpy);

    render(<SyncPage />);

    await waitFor(() => {
      expect(screen.getByText('Hapoalim Checking')).toBeInTheDocument();
    });
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.createRunner).toHaveBeenCalledWith({ attachJobId: 'job-42', kind: 'sync' });
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url)).toContain('/api/sync/status?job=job-42');
      expect((init as RequestInit | undefined)?.method ?? 'GET').toBe('GET');
    }
  });

  it('with ?kind=check&job= attaches even with a leftover plan, without starting a new job', async () => {
    nav.replace.mockClear();
    nav.params = new URLSearchParams('kind=check&job=check-7');
    const fetchSpy = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            jobId: 'check-7',
            kind: 'check',
            status: 'done',
            accounts: [
              {
                accountId: 'acc-2',
                name: 'Max Card',
                provider: 'max',
                phase: 'done',
                fetched: 3,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );
    vi.stubGlobal('fetch', fetchSpy);

    const actual = await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    nav.createRunner.mockImplementation(actual.createRealSyncRunner);

    await act(async () => {
      render(<SyncPage />);
    });
    expect(screen.getByText('Max Card')).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.createRunner).toHaveBeenCalledWith({ attachJobId: 'check-7', kind: 'check' });
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url)).toContain('/api/sync/status?job=check-7');
      expect((init as RequestInit | undefined)?.method ?? 'GET').toBe('GET');
    }
  });

  it('clicking a sign-in alert for the currently running job keeps the runner mounted and never cancels it', async () => {
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === '/api/sync' && init?.method === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-42' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-42') {
        return new Response(
          JSON.stringify({
            jobId: 'job-42',
            status: 'running',
            accounts: [
              {
                accountId: 'a',
                name: 'Acct A',
                provider: 'hapoalim',
                phase: 'fetch',
                fetched: 0,
                signInWaiting: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/sync/cancel')) {
        return new Response(JSON.stringify({ cancelled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation((opts: { attachJobId?: string; kind?: 'sync' | 'check' }) =>
      actualRunner.createRealSyncRunner({
        ...opts,
        fetcher,
        pollMs: 60_000,
        schedule: () => () => {},
      })
    );

    const { rerender } = render(<SyncPage />);
    await waitFor(() => {
      expect(screen.getByText(/Fetching from Acct A/)).toBeInTheDocument();
    });

    // Simulate clicking the sign-in notification, which navigates to /sync?job=job-42.
    nav.params = new URLSearchParams('job=job-42');
    rerender(<SyncPage />);

    await waitFor(() => {
      expect(screen.getByText('Acct A')).toBeInTheDocument();
    });
    expect(
      vi
        .mocked(fetcher)
        .mock.calls.map(([u]) => u)
        .filter((u) => u.includes('/api/sync/cancel'))
    ).toEqual([]);
  });

  it('retrying a failed job opened from a notification starts a fresh job instead of re-polling the old one', async () => {
    useJourneyStore.getState().clearSync();
    nav.params = new URLSearchParams('job=job-42');
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === '/api/sync/status?job=job-42') {
        return new Response(
          JSON.stringify({
            jobId: 'job-42',
            status: 'done',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'network', message: 'Timed out' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-43' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-43') {
        return new Response(
          JSON.stringify({
            jobId: 'job-43',
            status: 'done',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'done',
                fetched: 2,
                matched: 2,
                neu: 0,
                pending: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation((opts: { attachJobId?: string; kind?: 'sync' | 'check' }) =>
      actualRunner.createRealSyncRunner({
        ...opts,
        fetcher,
        pollMs: 0,
        schedule: (cb) => {
          cb();
          return () => {};
        },
      })
    );

    render(<SyncPage />);
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(
        vi.mocked(fetcher).mock.calls.some(([u, i]) => u === '/api/sync' && i?.method === 'POST')
      ).toBe(true);
    });
  });

  it('retrying after clicking a notification for the on-screen job does not cancel the retry', async () => {
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    let startCount = 0;
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === '/api/sync' && init?.method === 'POST') {
        startCount += 1;
        return new Response(JSON.stringify({ jobId: startCount === 1 ? 'job-1' : 'job-2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-1') {
        return new Response(
          JSON.stringify({
            jobId: 'job-1',
            status: 'done',
            accounts: [
              {
                accountId: 'a',
                name: 'Acct A',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'network', message: 'Timed out' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/sync/status?job=job-2') {
        return new Response(
          JSON.stringify({
            jobId: 'job-2',
            status: 'done',
            accounts: [
              {
                accountId: 'a',
                name: 'Acct A',
                provider: 'hapoalim',
                phase: 'done',
                fetched: 2,
                matched: 2,
                neu: 0,
                pending: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/sync/cancel')) {
        return new Response(JSON.stringify({ cancelled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation((opts: { attachJobId?: string; kind?: 'sync' | 'check' }) =>
      actualRunner.createRealSyncRunner({
        ...opts,
        fetcher,
        pollMs: 0,
        schedule: (cb) => {
          cb();
          return () => {};
        },
      })
    );

    const { rerender } = render(<SyncPage />);
    const retryBtn = await screen.findByRole('button', { name: /retry/i });

    // User clicked the failure notification for the on-screen job.
    nav.params = new URLSearchParams('job=job-1');
    rerender(<SyncPage />);

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(vi.mocked(fetcher).mock.calls.some(([u]) => u === '/api/sync/status?job=job-2')).toBe(
        true
      );
    });
    expect(
      vi
        .mocked(fetcher)
        .mock.calls.map(([u]) => u)
        .filter((u) => u.includes('/api/sync/cancel'))
    ).toEqual([]);
  });

  it.each([
    ['', 'job=job-1', '/api/sync', '/sync'],
    ['', 'kind=check&job=job-1', '/api/sync', '/sync'],
    ['kind=check', 'job=job-1', '/api/reconcile/check', '/sync?kind=check'],
  ])('keeps %s running through stale %s', async (launch, stale, endpoint, route) => {
    nav.replace.mockClear();
    nav.params = new URLSearchParams(launch);
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === endpoint && init?.method === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-2') {
        return new Response(
          JSON.stringify({
            jobId: 'job-2',
            status: 'running',
            accounts: [
              {
                accountId: 'a',
                name: 'Acct A',
                provider: 'hapoalim',
                phase: 'fetch',
                fetched: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/sync/status?job=job-1') {
        return new Response(
          JSON.stringify({
            jobId: 'job-1',
            status: 'done',
            accounts: [
              {
                accountId: 'a',
                name: 'Acct A',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'network', message: 'Old failure' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/sync/cancel')) {
        return new Response(JSON.stringify({ cancelled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation((opts: { attachJobId?: string; kind?: 'sync' | 'check' }) =>
      actualRunner.createRealSyncRunner({
        ...opts,
        fetcher,
        pollMs: 60_000,
        schedule: () => () => {},
      })
    );

    const { rerender } = render(<SyncPage />);
    await waitFor(() => {
      expect(
        screen.getByText(launch ? 'Checking balances' : /Fetching from Acct A/)
      ).toBeInTheDocument();
    });

    // User clicks a stale notification for an older job (job-1) while job-2 is running.
    nav.params = new URLSearchParams(stale);
    rerender(<SyncPage />);

    await waitFor(() => {
      expect(
        screen.getByText(launch ? 'Checking balances' : /Fetching from Acct A/)
      ).toBeInTheDocument();
    });
    expect(
      vi
        .mocked(fetcher)
        .mock.calls.map(([u]) => u)
        .filter((u) => u.includes('/api/sync/cancel'))
    ).toEqual([]);
    expect(nav.replace).toHaveBeenCalledWith(route);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('retrying a failed job opened from a notification uses the job lookback months', async () => {
    useJourneyStore.getState().clearSync();
    nav.params = new URLSearchParams('job=job-42');
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === '/api/sync/status?job=job-42') {
        return new Response(
          JSON.stringify({
            jobId: 'job-42',
            status: 'done',
            months: 3,
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'network', message: 'Timed out' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-43' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-43') {
        return new Response(
          JSON.stringify({
            jobId: 'job-43',
            status: 'done',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'done',
                fetched: 2,
                matched: 2,
                neu: 0,
                pending: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation(
      (opts: { attachJobId?: string; kind?: 'sync' | 'check'; months?: number }) =>
        actualRunner.createRealSyncRunner({
          ...opts,
          fetcher,
          pollMs: 0,
          schedule: (cb) => {
            cb();
            return () => {};
          },
        })
    );

    render(<SyncPage />);
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      const startCall = vi
        .mocked(fetcher)
        .mock.calls.find(([u, i]) => u === '/api/sync' && i?.method === 'POST');
      expect(startCall).toBeDefined();
      expect(JSON.parse(startCall?.[1]?.body as string)).toEqual({
        accountIds: ['acc-1'],
        months: 3,
      });
    });
  });

  it.each([
    ['job=job-2', true],
    ['kind=check&job=older', false],
  ] as const)('keeps an attached retry running through %s', async (query, leftover) => {
    if (!leftover) useJourneyStore.getState().clearSync();
    nav.replace.mockClear();
    nav.params = new URLSearchParams('job=job-1');
    const actualRunner =
      await vi.importActual<typeof import('@/lib/sync-runner')>('@/lib/sync-runner');
    let resolveRetryStatus: (() => void) | null = null;
    const retryStatusGate = new Promise<void>((resolve) => {
      resolveRetryStatus = resolve;
    });
    const fetcher = vi.fn<RealRunnerDeps['fetcher']>(async (url, init) => {
      if (url === '/api/sync/status?job=job-1') {
        return new Response(
          JSON.stringify({
            jobId: 'job-1',
            status: 'done',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'error',
                fetched: 0,
                error: { type: 'network', message: 'Timed out' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/sync/status?job=job-2') {
        await retryStatusGate;
        return new Response(
          JSON.stringify({
            jobId: 'job-2',
            status: 'running',
            accounts: [
              {
                accountId: 'acc-1',
                name: 'Hapoalim Checking',
                provider: 'hapoalim',
                phase: 'fetch',
                fetched: 0,
                signInWaiting: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/sync/cancel')) {
        return new Response(JSON.stringify({ cancelled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    nav.createRunner.mockImplementation((opts: { attachJobId?: string; kind?: 'sync' | 'check' }) =>
      actualRunner.createRealSyncRunner({
        ...opts,
        fetcher,
        pollMs: 60_000,
        schedule: () => () => {},
      })
    );

    const { rerender } = render(<SyncPage />);
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(
        vi.mocked(fetcher).mock.calls.some(([u, i]) => u === '/api/sync' && i?.method === 'POST')
      ).toBe(true);
    });
    resolveRetryStatus!();
    await waitFor(() => {
      expect(screen.getByText(/Fetching from Hapoalim Checking/)).toBeInTheDocument();
    });

    nav.params = new URLSearchParams(query);
    await act(async () => {
      rerender(<SyncPage />);
    });

    await waitFor(() => {
      expect(screen.getByText(/Fetching from Hapoalim Checking/)).toBeInTheDocument();
    });
    expect(
      vi
        .mocked(fetcher)
        .mock.calls.map(([u]) => u)
        .filter((u) => u.includes('/api/sync/cancel'))
    ).toEqual([]);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(nav.replace).toHaveBeenCalledWith('/sync?job=job-1');
  });
});
