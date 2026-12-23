// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ReconcileAll, reconcileAllPlan, type ReconcileAllView } from './reconcile-all';
import { reconcileCheck } from '@sync/test-support';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (over: Partial<ReconcileAllView> = {}): ReconcileAllView => ({
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Visa 7101',
  state: 'matches',
  differenceMilli: 0,
  check: reconcileCheck({ providerBalanceMilli: -5_000 }),
  ...over,
});

describe('reconcileAllPlan', () => {
  it('plans a matching account', () => {
    expect(reconcileAllPlan([view()]).candidates.map((c) => c.id)).toEqual(['acct-1']);
  });

  it('skips a check that waits for a payment to be cleared', () => {
    const waiting = view({
      billingDate: '2026-12-12',
      check: reconcileCheck({
        basis: 'bill',
        bill: { billingDate: '2026-12-12', amountMilli: 5_000, upToMilli: -5_000 },
        providerBalanceMilli: -5_000,
        paymentsToClear: [{ id: 'p1', date: '2026-12-01', amountMilli: 50, payee: 'Bank' }],
      }),
    });
    expect(reconcileAllPlan([waiting])).toEqual({ candidates: [], leftOut: 0 });
  });

  it('never plans an account whose rows wait for review, nor counts it as left out', () => {
    for (const savedBy of ['sync', undefined] as const) {
      const waiting = view({
        state: 'waitingReview',
        differenceMilli: null,
        check: reconcileCheck({
          providerBalanceMilli: -5_000,
          ...(savedBy === undefined ? {} : { savedBy }),
        }),
      });
      expect(reconcileAllPlan([waiting])).toEqual({ candidates: [], leftOut: 0 });
    }
  });

  it('plans a matching bill check by its bill', () => {
    const bill = { billingDate: '2026-12-12', amountMilli: 5_000, upToMilli: -5_000 };
    const plan = reconcileAllPlan([
      view({
        billingDate: '2026-12-12',
        reconcileCount: 4,
        check: reconcileCheck({ basis: 'bill', bill, providerBalanceMilli: -5_000 }),
      }),
    ]);
    expect(plan.candidates.map((c) => [c.id, c.bill])).toEqual([
      ['acct-1', { day: '12 Dec', expectedRows: 4, expectedBillingDate: '2026-12-12' }],
    ]);
  });
});

describe('ReconcileAll', () => {
  const card = (
    billingDate: string,
    amountMilli: number,
    reconcileCount: number,
    checkedAt: string
  ): ReconcileAllView =>
    view({
      ynabAccountId: 'card',
      ynabAccountName: 'Visa 7102',
      billingDate,
      reconcileCount,
      check: reconcileCheck({
        basis: 'bill',
        bill: { billingDate, amountMilli, upToMilli: -amountMilli },
        providerBalanceMilli: -amountMilli,
        checkedAt,
      }),
    });
  const bank = (balance: number, checkedAt: string): ReconcileAllView =>
    view({
      ynabAccountId: 'bank',
      ynabAccountName: 'Bank Alex',
      check: reconcileCheck({ providerBalanceMilli: balance, checkedAt }),
    });
  const differing = view({
    ynabAccountId: 'left',
    ynabAccountName: 'Visa 7103',
    check: reconcileCheck({
      providerBalanceMilli: -1_000,
      pendingAtSource: [
        { ynabId: 'r1', date: '2026-12-10', amountMilli: -100, payee: 'Cafe Alex' },
      ],
    }),
  });
  const openDialog = () =>
    fireEvent.click(screen.getByRole('button', { name: /^Reconcile all matching/ }));

  it('names the bill of a card and how many rows it would lock', () => {
    const { unmount } = render(<ReconcileAll views={[card('2026-12-12', 6_000, 4, 'T-1')]} />);
    openDialog();
    expect(screen.getByText('Visa 7102: the 12 Dec bill, 4 rows')).toBeInTheDocument();
    unmount();
    render(<ReconcileAll views={[card('2026-12-12', 6_000, 1, 'T-1')]} />);
    openDialog();
    expect(screen.getByText('Visa 7102: the 12 Dec bill, 1 row')).toBeInTheDocument();
  });

  it('shows and posts what the dialog showed when it opened, whatever a refetch brings', async () => {
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ reconciled: 2 }),
    }));
    vi.stubGlobal('fetch', fn);
    const onReconciled = vi.fn();
    const { rerender } = render(
      <ReconcileAll
        views={[card('2026-12-12', 6_000, 4, 'T-1'), bank(-5_000, 'T-2'), differing]}
        onReconciled={onReconciled}
      />
    );
    openDialog();
    const text = screen.getByRole('alertdialog').textContent;
    expect(text).toContain('Visa 7102: the 12 Dec bill, 4 rows');
    expect(text).toContain('1 matching account with rows that differ');

    // Another bill, count and balances with nothing left out; then no account to reconcile at all.
    for (const views of [[card('2027-01-10', 9_000, 7, 'T-3'), bank(-8_000, 'T-4')], []]) {
      rerender(<ReconcileAll views={views} onReconciled={onReconciled} />);
      expect(screen.getByRole('alertdialog').textContent).toBe(text);
    }
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );

    await waitFor(() => expect(onReconciled).toHaveBeenCalledTimes(1));
    expect(
      fn.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string) as unknown])
    ).toEqual([
      [
        '/api/reconcile/card',
        {
          expectedClearedBalance: -6_000,
          checkedAt: 'T-1',
          expectedRows: 4,
          expectedBillingDate: '2026-12-12',
        },
      ],
      ['/api/reconcile/bank', { expectedClearedBalance: -5_000, checkedAt: 'T-2' }],
    ]);
    // A later refetch with matching accounts does not open it again.
    rerender(<ReconcileAll views={[bank(-8_000, 'T-4')]} onReconciled={onReconciled} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
