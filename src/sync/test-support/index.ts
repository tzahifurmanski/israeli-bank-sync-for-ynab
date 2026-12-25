/**
 * Shared test-fixture builders (Test-Data-Builder style).
 *
 * Every builder here is `(overrides?: Partial<T>) => T`: realistic, deterministic defaults,
 * every field overridable, no derived fields (nothing a builder computes is something
 * production code also derives — callers pass literals). This module and its siblings are
 * TEST-ONLY: excluded from coverage (`!**\/test-support/**` in `src/jest.config.js`) and never
 * imported by production code.
 *
 * Web tests import this barrel via the existing `@sync/*` alias as `@sync/test-support`.
 */
export { providerTx } from './provider-tx.js';
export { providerBill, offCycleDebit } from './provider-bill.js';
export { ynabTx, subTx } from './ynab-tx.js';
export { candidateRow, pendingRow, shopCandidateRow, pendPendingRow } from './rows.js';
export { session } from './session.js';
export { sessionSummary } from './session-summary.js';
export { reconcileCheck } from './reconcile-check.js';
export { splitLine } from './splits.js';
export { RTA_ID, RTA_NAME, policyCategories } from './categories.js';
export { syncDecision, decisionStore } from './decisions.js';
export {
  JOB_NOW,
  accountInput,
  jobSpec,
  ynabPort,
  jobDeps,
  scriptedScraper,
  scrapedTxn,
  runJob,
  workerLogRecorder,
  type JobRun,
  type WorkerLogged,
} from './sync-job.js';
export { oneZeroJwt } from './onezero-tokens.js';
export { accountProgress, jobState } from './job-state.js';
export { itemAt } from './item-at.js';
export { logRecord, logRecordsOf, readableLog, workerRecordOf } from './log-text.js';
export { recordsLoggedBy } from './log-records.js';
