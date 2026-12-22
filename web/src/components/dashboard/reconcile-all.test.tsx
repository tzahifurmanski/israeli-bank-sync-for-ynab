import { describe, it, expect } from 'vitest';
import { reconcileAllPlan, type ReconcileAllView } from './reconcile-all';
import { reconcileCheck } from '@sync/test-support';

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

  it('skips a bill check that waits for a payment to be cleared', () => {
    const waiting = view({
      check: reconcileCheck({
        basis: 'bill',
        providerBalanceMilli: -5_000,
        paymentsToClear: [{ id: 'p1', date: '2026-12-01', amountMilli: 50, payee: 'Bank' }],
      }),
    });
    expect(reconcileAllPlan([waiting])).toEqual({ candidates: [], leftOut: 0 });
  });
});
