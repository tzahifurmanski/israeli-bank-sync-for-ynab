// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import ReconcilePage from './page';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ accountId: 'a' }),
  useRouter: () => ({ push: nav.push }),
}));
vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));
vi.mock('@/lib/reconcile-client', () => ({
  loadReconcile: async () => ({
    ok: true,
    accounts: [{ ynabAccountId: 'a', ynabAccountName: 'Acct A', provider: 'max' }],
  }),
}));
vi.mock('@/components/reconcile/reconcile-account', () => ({
  ReconcileAccount: ({ onCheckAgain }: { onCheckAgain: () => void }) => (
    <button onClick={onCheckAgain}>Check again</button>
  ),
}));

const reset = () => {
  useJourneyStore.getState().clearSync();
  useJourneyStore.getState().setRunning(null);
};
beforeEach(() => {
  nav.push.mockClear();
  reset();
});
afterEach(() => {
  cleanup();
  reset();
});

const checkAgain = async () => {
  render(<ReconcilePage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
};

describe('reconcile page — Check again', () => {
  it('launches a check of this account', async () => {
    await checkAgain();

    expect(nav.push).toHaveBeenCalledWith('/sync?kind=check');
    expect(useJourneyStore.getState().plan.map((p) => p.acct)).toEqual(['a']);
  });

  it.each([
    ['sync', '/sync'],
    ['check', '/sync?kind=check'],
  ] as const)('while a %s runs, shows that job and launches no other', async (kind, href) => {
    useJourneyStore.getState().setRunning({
      job: {
        jobId: 'j1',
        status: 'running',
        kind,
        accounts: [{ accountId: 'b', provider: 'max', phase: 'fetch', fetched: 0 }],
      },
    });

    await checkAgain();

    expect(nav.push).toHaveBeenCalledWith(href);
    expect(useJourneyStore.getState().job).toMatchObject({ id: 'j1', kind });
    expect(useJourneyStore.getState().plan.map((p) => p.acct)).toEqual(['b']);
  });
});
