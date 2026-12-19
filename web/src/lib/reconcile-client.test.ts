import { describe, it, expect } from 'vitest';
import { reconcileCheck } from '@sync/test-support';
import { parseReconcileViews } from './reconcile-client';

const view = (over: Record<string, unknown> = {}) => ({
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Visa 7101',
  provider: 'max',
  state: 'reconciled',
  differenceMilli: 0,
  liveClearedMilli: -5_000,
  lastReconciledAt: null,
  check: reconcileCheck(),
  ...over,
});

describe('parseReconcileViews', () => {
  it('keeps a view whose state is reconciled, with or without reconciledAt', () => {
    expect(parseReconcileViews({ accounts: [view()] })).toHaveLength(1);
    expect(
      parseReconcileViews({ accounts: [view({ reconciledAt: '2026-12-12T10:00:00.000Z' })] })
    ).toHaveLength(1);
    expect(parseReconcileViews({ accounts: [view({ reconciledAt: null })] })).toHaveLength(1);
  });

  it('drops a view with a mistyped reconciledAt or an unknown state', () => {
    expect(parseReconcileViews({ accounts: [view({ reconciledAt: 5 })] })).toEqual([]);
    expect(parseReconcileViews({ accounts: [view({ state: 'done' })] })).toEqual([]);
  });
});
