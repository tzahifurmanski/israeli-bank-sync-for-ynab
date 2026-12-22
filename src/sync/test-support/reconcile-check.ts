import { RECONCILE_CHECK_SCHEMA_VERSION, type ReconcileCheck } from '../reconcile-check.js';

/** Test-Data-Builder for one account's stored balance check: a match against a −₪5 balance. */
export function reconcileCheck(overrides: Partial<ReconcileCheck> = {}): ReconcileCheck {
  return {
    schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
    ynabAccountId: 'acct-1',
    provider: 'max',
    checkedAt: '2026-05-31T12:00:00.000Z',
    window: { start: '2026-05-01', end: '2026-05-31' },
    basis: 'creditUsed',
    providerBalanceMilli: -5_000,
    balanceDate: null,
    bill: null,
    billCandidates: [],
    reconcileIds: [],
    laterBillReconciledIds: [],
    laterBillCleared: 0,
    paymentsNotCleared: 0,
    paymentsToClear: [],
    ynabClearedAtCheck: -5_000,
    atSourceNotInYnab: [],
    clearedInYnabNotAtSource: [],
    pendingAtSource: [],
    completedAtSourceUnclearedInYnab: [],
    transfersNotChecked: 0,
    ...overrides,
  };
}
