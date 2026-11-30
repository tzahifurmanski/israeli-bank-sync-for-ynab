/**
 * A re-export, and nothing else (DECISIONS #133). Everything here lives in one of the modules
 * below; this file keeps the import path that the web app, the scripts and the tests already use.
 * New code imports the module that owns the name. Never add code here: a new export goes in its
 * owning module (and here only if an existing importer needs it by this path).
 *
 * - `milliunits.ts`: currency units <-> milliunits.
 * - `match-criteria.ts`: the day windows, what a pending YNAB row is, the ledger key, the
 *   pairwise date+amount tests.
 * - `match-transactions.ts`: `matchTransactions` and the order of its tiers.
 * - `match-tiers.ts`: one function per tier (internal to matching; nothing here re-exports it).
 * - `import-id.ts`: building and reading import ids, legacy forms included.
 * - `payee-names.ts`: payee-name normalisation and matching, and the transfer-payee label.
 * - `payee-history.ts`: the payee -> category and payee -> split-shape maps learned from YNAB.
 * - `ynab-payloads.ts`: the create and update bodies sent to YNAB.
 * - `row-approval.ts`: when a review row is approvable, and the row-patch transforms.
 * - `provider-transaction.ts`: a scraper's raw row as a `ProviderTransaction`.
 */
export { toMilliunits, fromMilliunits } from './milliunits.js';
export {
  isPendingTransaction,
  providerKey,
  MATCH_LOOKBACK_DAYS,
  SCHEDULE_MATCH_DRIFT_DAYS,
  HISTORY_LOOKBACK_DAYS,
  LEGACY_IMPORT_ID_MAX_DRIFT_DAYS,
} from './match-criteria.js';
export { matchTransactions, type MatchOptions } from './match-transactions.js';
export {
  generateImportId,
  LEGACY_IMPORT_ID_CODES,
  importIdCandidates,
  type ImportIdCandidates,
} from './import-id.js';
export {
  MIN_PAYEE_MATCH_LENGTH,
  payeeNamesMatch,
  normalizePayeeName,
  findMatchingPayee,
  isTransferPayeeName,
  transferPayeeLabel,
} from './payee-names.js';
export {
  buildPayeeCategoryMap,
  findPayeeCategory,
  buildSplitShapeMap,
  findSplitShape,
} from './payee-history.js';
export {
  toYnabTransactions,
  toYnabUpdateTransactions,
  writesBankTruth,
  nonBlank,
  stripUnassignableCategories,
  assignableCategoryIds,
  toYnabTransferTransactions,
  toYnabTransferUpdates,
  type CategorizedTransaction,
  type ToYnabCreateOptions,
  type CategorizedPendingMatch,
  type ToYnabUpdateOptions,
  type TransferTransaction,
  type TransferPendingMatch,
} from './ynab-payloads.js';
export {
  isTransferRow,
  healStaleTransferPayee,
  expectedTotalMilliunits,
  rowIsApprovable,
  withApprovalDemotion,
  composeRowUpdate,
  isAutoApprovable,
} from './row-approval.js';
export { parseProviderDate, normalizeProviderTransaction } from './provider-transaction.js';
