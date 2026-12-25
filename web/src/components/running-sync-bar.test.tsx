// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import { RunningSyncBar } from './running-sync-bar';

const nav = vi.hoisted(() => ({ path: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

let answer: unknown;
const running = (kind?: 'check') => ({
  job: {
    jobId: 'j1',
    status: 'running',
    ...(kind ? { kind } : {}),
    accounts: [{ accountId: 'a', name: 'Acct A', provider: 'max', phase: 'fetch', fetched: 1 }],
  },
});

beforeEach(() => {
  nav.path = '/';
  answer = running();
  useJourneyStore.getState().clearSync();
  useJourneyStore.getState().setRunning(null);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(answer)))
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RunningSyncBar', () => {
  it('says a sync is running and links back to it, adopting the job on the way', async () => {
    render(<RunningSyncBar />);
    const link = await screen.findByRole('link', { name: 'View progress' });
    expect(screen.getByText('A sync is running')).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/sync');
    fireEvent.click(link);
    expect(useJourneyStore.getState().job).toMatchObject({ id: 'j1', kind: 'sync' });
  });

  it('words a balance check as one, and links to its screen', async () => {
    answer = running('check');
    render(<RunningSyncBar />);
    const link = await screen.findByRole('link', { name: 'View progress' });
    expect(screen.getByText('A balance check is running')).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/sync?kind=check');
  });

  it('shows nothing with no job, and nothing on the sync screen itself', async () => {
    nav.path = '/sync';
    render(<RunningSyncBar />);
    await waitFor(() => expect(useJourneyStore.getState().running).not.toBeNull());
    expect(screen.queryByRole('link')).toBeNull();
    cleanup();

    nav.path = '/';
    answer = { job: null };
    render(<RunningSyncBar />);
    await waitFor(() => expect(useJourneyStore.getState().running).toBeNull());
    expect(screen.queryByRole('link')).toBeNull();
  });
});
