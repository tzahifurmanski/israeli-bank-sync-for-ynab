// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { useJourneyStore } from '@/stores/journey-store';
import type { CancelOutcome, SyncRunner } from '@/lib/sync-runner';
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
});
