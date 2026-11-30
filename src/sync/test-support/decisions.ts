import {
  DECISION_SCHEMA_VERSION,
  type SyncDecision,
  type SyncDecisionStore,
} from '../sync-decisions.js';

/** One ledger reconciliation: the Partner pending row settled on 2026-07-24. */
export const syncDecision = (overrides: Partial<SyncDecision> = {}): SyncDecision => ({
  ynabAccountId: 'acct-1',
  providerKey: '30000000950',
  ynabTransactionId: 'ynab-1',
  at: '2026-07-24T15:37:00.000Z',
  ...overrides,
});

/** A current-schema ledger holding exactly `decisions`. */
export const decisionStore = (decisions: SyncDecision[] = []): SyncDecisionStore => ({
  schemaVersion: DECISION_SCHEMA_VERSION,
  decisions,
});
