// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import type { SyncRunner } from '@/lib/sync-runner';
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
    return () => {};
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
