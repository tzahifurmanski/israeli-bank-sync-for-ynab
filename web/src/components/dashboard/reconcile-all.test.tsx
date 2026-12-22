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

  it('plans a matching bill check by its bill', () => {
    const bill = { billingDate: '2026-12-12', amountMilli: 5_000, upToMilli: -5_000 };
    const plan = reconcileAllPlan([
      view({
        billingDate: '2026-12-12',
        check: reconcileCheck({ basis: 'bill', bill, providerBalanceMilli: -5_000 }),
      }),
    ]);
    expect(plan.candidates.map((c) => [c.id, c.bill])).toEqual([['acct-1', '12 Dec']]);
  });
});
