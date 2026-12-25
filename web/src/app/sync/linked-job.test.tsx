// @vitest-environment jsdom
// /sync?job=<id>: the screen a notification opens.
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { useJourneyStore } from '@/stores/journey-store';
import { itemAt } from '@sync/test-support';
import type { JobState } from '@sync/sync-events';
import type { SyncPlanItem } from '@sync/sync-plan';
import SyncPage from './page';

const nav = vi.hoisted(() => ({ replace: vi.fn(), params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => nav.params,
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

const item: SyncPlanItem = {
  acct: 'a',
  name: 'Acct A',
  provider: 'max',
  fetched: 0,
  matched: 0,
  neu: 0,
  pending: 0,
};
const running: JobState = {
  jobId: 'j-new',
  status: 'running',
  accounts: [{ accountId: 'a', name: 'Acct A', provider: 'max', phase: 'fetch', fetched: 4 }],
};
const failed: JobState = {
  jobId: 'j-old',
  status: 'done',
  months: 3,
  accounts: [
    {
      accountId: 'b',
      name: 'Acct B',
      provider: 'visaCal',
      phase: 'error',
      fetched: 0,
      error: { type: 'unknown', message: 'The bank did not answer' },
    },
  ],
};

let calls: { method: string; url: string; body: unknown }[] = [];
let jobs: Record<string, () => Response>;
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_REAL_SYNC', '1');
  calls = [];
  jobs = { 'j-new': () => json(running), 'j-old': () => json(failed) };
  nav.params = new URLSearchParams();
  nav.replace.mockClear();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      });
      if (url === '/api/sync') return json({ jobId: 'j-new' });
      if (url === '/api/sync/current') return json({ job: null });
      const id = new URL(url, 'http://localhost').searchParams.get('job') ?? '';
      return jobs[id]?.() ?? json({ error: 'job not found' }, 404);
    })
  );
  useJourneyStore.getState().clearSync();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const starts = () => calls.filter((c) => c.method === 'POST' && c.url === '/api/sync');
const cancels = () => calls.filter((c) => c.url.startsWith('/api/sync/cancel'));

describe('/sync?job=<id>', () => {
  it('shows that job and starts nothing', async () => {
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    expect(await screen.findByText('Acct B')).toBeInTheDocument();
    expect(await screen.findByText(/The bank did not answer/)).toBeInTheDocument();
    expect(starts()).toEqual([]);
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it('is a balance check when the job is one, whatever the address says', async () => {
    jobs['j-old'] = () => json({ ...failed, kind: 'check' });
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    expect(await screen.findByText('Check failed')).toBeInTheDocument();
  });

  it('opened for the job on screen, keeps following it: nothing is started or cancelled', async () => {
    useJourneyStore.getState().setSyncPlan([item], ['a']);
    const { rerender } = render(<SyncPage />);
    expect(await screen.findByText(/Fetching from Acct A/)).toBeInTheDocument();

    nav.params = new URLSearchParams('job=j-new');
    rerender(<SyncPage />);
    expect(await screen.findByText(/Fetching from Acct A/)).toBeInTheDocument();
    expect(starts()).toHaveLength(1);
    expect(cancels()).toEqual([]);
  });

  it('opened for an older job while one runs, shows the older one and cancels nothing', async () => {
    useJourneyStore.getState().setSyncPlan([item], ['a']);
    const { rerender } = render(<SyncPage />);
    expect(await screen.findByText(/Fetching from Acct A/)).toBeInTheDocument();

    nav.params = new URLSearchParams('job=j-old');
    rerender(<SyncPage />);
    expect(await screen.findByText('Acct B')).toBeInTheDocument();
    expect(screen.queryByText('Acct A')).toBeNull();
    expect(starts()).toHaveLength(1);
    expect(cancels()).toEqual([]);
  });

  it('a Retry there starts a new job, with the lookback of the one that failed', async () => {
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^retry/i }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(itemAt(starts(), 0).body).toMatchObject({ accountIds: ['b'], months: 3 });
  });

  it('a job that failed before any account began is shown failed, never done', async () => {
    jobs['j-old'] = () =>
      json({
        jobId: 'j-old',
        status: 'error',
        accounts: [],
        error: { type: 'unknown', message: 'Credentials are not loaded' },
      });
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    expect(await screen.findByText(/Credentials are not loaded/)).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Done')).toBeNull();
  });

  it('a job the server has forgotten goes home and says so', async () => {
    nav.params = new URLSearchParams('job=j-gone');
    render(<SyncPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
    expect(toast).toHaveBeenCalledWith('That sync is no longer available', expect.anything());
    expect(starts()).toEqual([]);
  });

  it('a job that cannot be read goes home with the reason and the reference', async () => {
    jobs['j-old'] = () =>
      new Response(JSON.stringify({ error: 'It broke' }), {
        status: 500,
        headers: { 'x-trace-id': 'trace-1' },
      });
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('It broke'));
  });

  it('an unreachable app goes home and says so', async () => {
    jobs['j-old'] = () => {
      throw new TypeError('Failed to fetch');
    };
    nav.params = new URLSearchParams('job=j-old');
    render(<SyncPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
    expect(toast.error).toHaveBeenCalledWith('Could not open that sync');
  });
});
