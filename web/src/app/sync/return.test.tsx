// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import type { JobState } from '@sync/sync-events';
import type { SyncPlanItem } from '@sync/sync-plan';
import SyncPage from './page';

const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

const item = (acct: string, name: string): SyncPlanItem => ({
  acct,
  name,
  provider: 'max',
  fetched: 0,
  matched: 0,
  neu: 0,
  pending: 0,
});

/** One account finished, one fetching. */
const job: JobState = {
  jobId: 'j1',
  status: 'running',
  accounts: [
    { accountId: 'a', name: 'Acct A', provider: 'max', phase: 'done', fetched: 9, neu: 2 },
    { accountId: 'b', name: 'Acct B', provider: 'max', phase: 'fetch', fetched: 4 },
  ],
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

let calls: string[] = [];
let statusAnswer: () => Response;
let current: unknown;

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_REAL_SYNC', '1');
  calls = [];
  statusAnswer = () => json(job);
  current = { job: null };
  nav.replace.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/sync') return json({ jobId: 'j1' });
      if (url === '/api/sync/current') return json(current);
      if (url.startsWith('/api/sync/status')) return statusAnswer();
      return json({ cancelled: true });
    })
  );
  useJourneyStore.getState().clearSync();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const starts = () => calls.filter((c) => c === 'POST /api/sync').length;
const cancels = () => calls.filter((c) => c.startsWith('POST /api/sync/cancel')).length;
const launch = () =>
  useJourneyStore.getState().setSyncPlan([item('a', 'Acct A'), item('b', 'Acct B')], ['a', 'b']);

async function expectProgress(): Promise<void> {
  await waitFor(() => expect(screen.getByText('2 new')).toBeInTheDocument());
  expect(screen.getByText('Acct A')).toBeInTheDocument();
  expect(screen.getByText('Acct B')).toBeInTheDocument();
  expect(screen.getByText('4')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /cancel sync/i })).toBeInTheDocument();
}

describe('/sync page: leaving and returning', () => {
  it('leaves Sync all running, and on return shows its progress without starting again', async () => {
    launch();
    const first = render(<SyncPage />);
    await expectProgress();
    first.unmount();

    render(<SyncPage />);
    await expectProgress();
    expect(starts()).toBe(1);
    expect(cancels()).toBe(0);
  });

  it('a job that finished while away is shown finished, never started again', async () => {
    launch();
    const first = render(<SyncPage />);
    await expectProgress();
    first.unmount();

    statusAnswer = () => json({ ...job, status: 'done' });
    render(<SyncPage />);
    expect(await screen.findByRole('button', { name: /review/i })).toBeInTheDocument();
    expect(starts()).toBe(1);
  });

  it('a job the server has forgotten goes home, and nothing is started', async () => {
    launch();
    const first = render(<SyncPage />);
    await expectProgress();
    first.unmount();

    statusAnswer = () => json({ error: 'job not found' }, 404);
    render(<SyncPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
    expect(starts()).toBe(1);
  });

  it('after a reload, attaches to the job the server says is running', async () => {
    current = { job, months: 3 };
    render(<SyncPage />);
    await expectProgress();
    expect(starts()).toBe(0);
    expect(useJourneyStore.getState().launchMonths).toBe(3);
  });

  // The job carries the config's provider strings, not the screen's keys (`visaCal` vs `cal`).
  it.each(['visaCal', 'oneZero', 'hapoalim', 'isracard', 'amex', 'max'])(
    'after a reload, shows the running job of a %s account',
    async (provider) => {
      const running: JobState = {
        ...job,
        accounts: job.accounts.map((a) => ({ ...a, provider })),
      };
      current = { job: running };
      statusAnswer = () => json(running);
      render(<SyncPage />);
      await expectProgress();
    }
  );

  it('with no plan and no running job, goes home', async () => {
    render(<SyncPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
    expect(starts()).toBe(0);
  });
});
