import type { ErrorCode } from './error-codes.js';

/**
 * Transaction from Israeli bank provider (normalized)
 */
export interface ProviderTransaction {
  /** Transaction date in YYYY-MM-DD format */
  date: string;
  /** Amount in currency units (negative for outflow) */
  amount: number;
  /** Merchant/payee description */
  description: string;
  /** Optional memo */
  memo?: string;
  /** Unique identifier from the provider (may be absent for pending transactions) */
  identifier?: string;
  /** Original transaction type */
  type: 'normal' | 'installments';
  /** Category from provider (Hebrew) - used as hint for YNAB category matching */
  providerCategory?: string;
  /** Set only when the provider's `status` is `'pending'`; absent for a posted row. */
  pending?: true;
  /**
   * The day the card company charges this row to the bank account (YYYY-MM-DD, Israel), from the
   * scraper's `processedDate`. Set only on a bill-basis card's balance-check rows and never on a
   * sync's; it has no part in the `import_id`.
   */
  billingDate?: string;
  /** Original transaction amount in `originalCurrency` (currency units, negative for outflow). */
  originalAmount?: number;
  /** Original transaction currency (e.g. `'USD'`, `'EUR'`, `'ILS'`). */
  originalCurrency?: string;
  /** Instalment position (`{ number, total }`) when the transaction is an instalment. */
  installments?: { number: number; total: number };
}

/**
 * One line of an EXISTING YNAB split, as read back from the API. Structurally typed (not
 * src/ynab's SubTransaction) so src/sync stays decoupled from API shapes — the sync
 * layer only needs the fields it actually reasons about (amount/category/memo/payee/transfer),
 * not the full wire shape YNAB happens to return today.
 */
export interface YnabSubTransaction {
  id: string;
  /** Signed milliunits. MAY be opposite in sign to the parent — YNAB permits a refund line
   *  inside an outflow split (e.g. a partial return folded into the same charge). Only the
   *  exact SUM across all lines is constrained to equal the parent amount. */
  amount: number;
  category_id: string | null;
  category_name: string | null;
  memo: string | null;
  payee_name: string | null;
  transfer_account_id: string | null;
}

/**
 * Transaction from YNAB (simplified)
 */
export interface YnabTransaction {
  id: string;
  /** Transaction date in YYYY-MM-DD format */
  date: string;
  /** Amount in milliunits */
  amount: number;
  /** Payee name */
  payee_name: string | null;
  /** Memo */
  memo: string | null;
  /** Import ID if present */
  import_id: string | null;
  /** Category ID */
  category_id?: string | null;
  /** Category name */
  category_name?: string | null;
  /** Cleared status */
  cleared?: 'cleared' | 'uncleared' | 'reconciled';
  /** This transaction's split lines, when it IS a split. ABSENT (not `[]`) for a non-split, so
   *  mapper output for a non-split transaction stays byte-identical to before this field
   *  existed. Presence with length >= 1 IS the split signal — see `isSplitTransaction`. */
  subtransactions?: YnabSubTransaction[];
  /** Set (to the OTHER account's id) when this transaction IS an inter-account transfer.
   *  ABSENT/`null` for a regular transaction, matching the `subtransactions` field's own
   *  "absent for the ordinary case" convention above — see `mapYnabTransactions`. A transfer
   *  legitimately carries no `category_id` (YNAB: "Category not needed"), so this is what lets
   *  the import_id-match-left-Uncategorized rule in `matchTransactions` tell "a transfer we
   *  created on purpose" apart from "an import YNAB silently left Uncategorized". */
  transfer_account_id?: string | null;
  /** Set when YNAB MERGED an import into this row (typically a scheduled occurrence the import
   *  auto-matched): the visible row keeps its own date and has NO `import_id` — the hidden
   *  imported row carries ours, and the list endpoint never returns it. ABSENT/`null` otherwise,
   *  same conditional-spread convention as `transfer_account_id` (see `mapYnabTransactions`).
   *  What the schedule-merge tier in `matchTransactions` keys on. */
  matched_transaction_id?: string | null;
}

/** The matching rules, by the tier of `match-transactions.ts` that applies each. */
export type MatchRule =
  | 'importId'
  | 'ledger'
  | 'clearedDateAmount'
  | 'pendingDateAmount'
  | 'restatementRepair'
  | 'legacyIdDateOnly'
  | 'transferPlaceholder'
  | 'pendingPayee'
  | 'pendingFuzzyPayee'
  | 'scheduleMerged';

/** Which rule decided that a bank row is this YNAB row. */
export interface MatchedBy {
  ynabId: string;
  rule: MatchRule;
}

/**
 * Result of matching provider transactions against YNAB
 */
export interface MatchResult {
  /** Transactions that don't exist in YNAB */
  newTransactions: ProviderTransaction[];
  /** Transactions that already exist in YNAB (matched) */
  matchedTransactions: Array<{
    provider: ProviderTransaction;
    ynab: YnabTransaction;
  }>;
  /** Provider transactions that match pending/uncleared YNAB transactions (should be updated, not created) */
  pendingMatches: Array<{
    provider: ProviderTransaction;
    ynab: YnabTransaction;
  }>;
  /**
   * The rule behind each entry of `matchedTransactions` and `pendingMatches`, in the order the
   * rows were placed. For diagnosis only: nothing decides anything by it.
   */
  matchedBy?: MatchedBy[];
  /** Summary statistics */
  stats: {
    total: number;
    new: number;
    matched: number;
    pending: number;
  };
}

/**
 * A split line in YNAB's WRITE shape. A strict subset of the API's SaveSubTransaction — only
 * the fields `toSaveSubtransactions` (src/sync/splits.ts) actually emits.
 */
export interface YnabSaveSubTransaction {
  /** Signed milliunits (see `YnabSubTransaction.amount` for the mixed-sign note). */
  amount: number;
  category_id?: string | null;
  memo?: string | null;
  payee_name?: string;
  payee_id?: string;
}

/**
 * Transaction ready to be created in YNAB
 */
export interface YnabCreateTransaction {
  account_id: string;
  date: string;
  amount: number;
  /** External payee name (regular rows). Mutually exclusive with payee_id. */
  payee_name?: string;
  /** Transfer payee id = the target account's transfer_payee_id (transfer rows). */
  payee_id?: string;
  memo?: string;
  import_id?: string;
  cleared?: 'cleared' | 'uncleared' | 'reconciled';
  approved?: boolean;
  /** Category ID — required for regular rows; omitted for transfers (YNAB: "Category not
   *  needed"); explicit `null` for a split row (a split's category is carried by
   *  `subtransactions` instead — YNAB rejects a split that also names a category_id). */
  category_id?: string | null;
  /** Split lines. Presence (length >= 1) makes this a split create; `category_id` must then be
   *  omitted or null. See docs/reference/sync-logic.md ("Split transactions" and "YNAB API
   *  gotchas") for the create-vs-update asymmetry. */
  subtransactions?: YnabSaveSubTransaction[];
}

/** The winning category for one slice of a payee's history. */
export interface PayeeCategoryPick {
  categoryId: string;
  categoryName: string;
  /** Number of times this payee-category pair was used in that slice */
  count: number;
}

/**
 * Mapping of payee name to its most common category.
 *
 * The top-level fields are the payee's OVERALL winner. `outflow`/`inflow` split the same history
 * by the sign of the amount, because a payee that moves money both ways (`bit`, `העברה`) is
 * categorized differently in each direction — reading only the overall winner is what used to put
 * `Inflow: Ready to Assign` on expenses. Both are optional so sessions written before the fix, and
 * the review UI reading a serialized older session, still work (see `pickDirectionalCategory`).
 */
export interface PayeeCategoryMapping {
  /** Normalized payee name (lowercase, trimmed) */
  payeeName: string;
  /** Original payee name (for display) */
  originalPayeeName: string;
  /** Most frequently used category ID, across the payee's whole history */
  categoryId: string;
  /** Category name (for display) */
  categoryName: string;
  /** Number of times this payee-category pair was used */
  count: number;
  /** Winning category among this payee's OUTFLOW (negative-amount) history. */
  outflow?: PayeeCategoryPick | null;
  /** Winning category among this payee's INFLOW (positive-amount) history. */
  inflow?: PayeeCategoryPick | null;
}

/**
 * How a category suggestion was derived — the SINGLE source of truth, used both to derive the
 * union below and for runtime validation when a suggestion arrives over the PATCH route, so
 * the two can never drift (same pattern as {@link SYNC_SESSION_STATUSES}).
 *
 * - `rule` — pre-assigned by a provider rule (config-driven).
 * - `session_learned` — copied from a row the user categorized + approved earlier in THIS
 *   review (see `category-propagation.ts`). Unlike `payee_history`, nothing is persisted.
 * - `agent` — PROPOSED by an AI agent through the review MCP server (`mcp-servers/review`,
 *   DECISIONS #131). Only the row-patch path's agent branch writes one, and never at `high`
 *   confidence ({@link AGENT_CONFIDENCE_LEVELS}), so the row stays in "needs review".
 */
export const CATEGORY_SUGGESTION_SOURCES = [
  'payee_history',
  'provider_category',
  'business_name',
  'web_search',
  'fuzzy_match',
  'rule',
  'session_learned',
  'agent',
] as const;

export type CategorySuggestionSource = (typeof CATEGORY_SUGGESTION_SOURCES)[number];

/** Every confidence level, for the same derive-and-validate reason as the sources above. */
export const CATEGORY_CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;

export type CategoryConfidence = (typeof CATEGORY_CONFIDENCE_LEVELS)[number];

/**
 * The confidence levels an agent's proposal may carry (DECISIONS #131). Never `high`: the
 * "needs review" tab and `approve-auto-categorized` both key on `high`, and an agent's guess must
 * stay where a person looks at it.
 */
export const AGENT_CONFIDENCE_LEVELS = ['medium', 'low'] as const;

export type AgentConfidence = (typeof AGENT_CONFIDENCE_LEVELS)[number];

/**
 * What marks a row patch as an AI agent's PROPOSAL rather than a person's edit (DECISIONS #131).
 * Sent only by the review MCP server; `applyRowPatch` (web/src/lib/row-patch.ts) then applies it
 * to a `pending` row only, to the payee, the category and the memo only, and records each value
 * it wrote ({@link AgentFieldProposal}, `categorySuggestion.source: 'agent'`).
 */
export interface AgentProposalMeta {
  /** Why the agent proposes it, in its own words. Shown to the person as the chip's tooltip. */
  reason: string;
  confidence: AgentConfidence;
}

/**
 * A value an agent wrote into one field of a row, and why. The field is still the agent's while
 * the row's live value equals `value` (`agentOwnsPayee` / `agentOwnsMemo` in
 * `agent-proposal.ts`); a person who changes it makes it theirs.
 */
export interface AgentFieldProposal {
  value: string;
  reason: string;
}

/**
 * Category suggestion for a transaction
 */
export interface CategorySuggestion {
  /** The suggested category ID */
  categoryId: string;
  /** The suggested category name */
  categoryName: string;
  /** How the suggestion was derived */
  source: CategorySuggestionSource;
  /** Distinguishes a provider-rule category directive from a category-convention rule. */
  ruleKind?: 'provider' | 'category';
  /** Confidence level */
  confidence: CategoryConfidence;
  /** Explanation of why this category was suggested */
  reason: string;
}

/**
 * Transaction with category suggestion ready for user approval
 */
export interface TransactionForApproval {
  /** The original provider transaction */
  transaction: ProviderTransaction;
  /** Suggested category (if found) */
  suggestion?: CategorySuggestion;
  /** Whether category was auto-assigned from payee history */
  autoAssigned: boolean;
}

/**
 * Transaction fields to update on an existing YNAB transaction
 */
export interface YnabUpdateTransaction {
  id: string;
  payee_name?: string;
  /** Transfer payee id = target account's transfer_payee_id (converts the tx to a transfer). */
  payee_id?: string;
  /** Bank-truth date (YYYY-MM-DD) — set on every pending-row update whose YNAB row is not a
   *  split, so an estimated date (a scheduled occurrence, a ±3-day match) is corrected on
   *  import. YNAB ignores date changes on SPLIT transactions (measured), which is why split rows
   *  and split conversions never set it. */
  date?: string;
  /** Bank-truth amount in milliunits — same reasoning as `date`. */
  amount?: number;
  /** Explicit `null` clears the YNAB memo (the user removed it in review). */
  memo?: string | null;
  /** Explicit `null` clears a category — needed when the update turns the row into a split
   *  (see `subtransactions`), since YNAB rejects a split update that also names a category_id. */
  category_id?: string | null;
  cleared?: 'cleared' | 'uncleared' | 'reconciled';
  approved?: boolean;
  /** Split lines. Presence (length >= 1) turns this update into a split. Whether an existing
   *  NON-split transaction can be converted to a split via this path at all is the exact
   *  question `PENDING_SPLIT_CONVERSION_SUPPORTED` (src/sync/splits.ts) gates. */
  subtransactions?: YnabSaveSubTransaction[];
}

/**
 * One user-editable line of a split, at the REVIEW-ROW level (as opposed to
 * `YnabSubTransaction`/`YnabSaveSubTransaction`, which are the API's read/write shapes).
 * Always MILLIUNITS, matching every other amount in this module.
 */
export interface SplitLine {
  /** Stable id within the row: "sl-1", "sl-2", …. React keys / focus / `applyRemainderTo`
   *  target it. NEVER sent to YNAB — see `toSaveSubtransactions`. */
  lineId: string;
  /** Signed milliunits (see `YnabSubTransaction.amount` for the mixed-sign note). */
  amount: number;
  categoryId: string | null;
  categoryName: string | null;
  memo: string | null;
}

/**
 * A learned "how this payee is usually split" template, mined from YNAB history (e.g. a
 * recurring bill that is always split Internet/Phone). Feeds `buildSplitSuggestion` to
 * pre-fill the editor without guessing.
 */
export interface SplitShape {
  /** Normalized payee name — the map key. */
  payeeName: string;
  originalPayeeName: string;
  lines: Array<{ categoryId: string; categoryName: string; amount: number; memo: string | null }>;
  /** The SOURCE transaction's total (milliunits) that this shape was learned from — the
   *  baseline `buildSplitSuggestion` compares the current row's total against. */
  total: number;
  /** YYYY-MM-DD — the recency tiebreak when a payee has more than one candidate shape. */
  date: string;
  /** How many times this exact split shape has been seen for this payee in history. Drives
   *  `SplitSuggestion.confidence`. */
  count: number;
}

/**
 * The row-level pre-fill that opens the split editor. Deliberately a SEPARATE type from
 * `CategorySuggestion` rather than reusing/extending it: `CategorySuggestion.categoryId` is a
 * non-nullable `string` read UNGUARDED in roughly 8 places across the codebase, and a split
 * suggestion has no single category id to offer there — bolting split data onto
 * `CategorySuggestion` would either violate that invariant or force a defensive null-check at
 * every existing call site for a case that can't occur there.
 */
export interface SplitSuggestion {
  /** Carried at the TEMPLATE's amounts, deliberately NOT scaled to the current row's total —
   *  see `buildSplitSuggestion` for why. May therefore not balance; the remainder is shown to
   *  the user to clear in one click. */
  lines: SplitLine[];
  source: 'payee_split_history';
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  /** The shape's own total (milliunits), i.e. `SplitShape.total` — kept alongside the lines so
   *  the UI can show "usually ₪X.XX" even though `lines` isn't scaled to it. */
  templateTotal: number;
}

/**
 * A sync session captures the result of fetching and matching provider transactions
 * against YNAB. It is persisted as JSON for the web GUI to review and import.
 */
/**
 * The session file schema this build writes and reads (DECISIONS #125). ONE constant, bumped
 * deliberately: a bump must come with a migration in `loadSyncSession` for every older version
 * (a file with no `schemaVersion` is version 1), because the server writes back whatever it loads.
 * A file from a NEWER version is refused on load and left untouched, never guessed at.
 */
export const SESSION_SCHEMA_VERSION = 1;

export interface PartialSyncState {
  succeededWindows: Array<{ start: string; end: string }>;
  missingWindows: Array<{ start: string; end: string }>;
  /** The login and card its rows came from, as the account was mapped then: a retry refuses to
   *  merge the rows of another one. A field the mapping left out is absent here. */
  source?: { itemName?: string; providerAccountNumber?: string };
  /**
   * Every bank row each succeeded window returned, as fetched and in fetch order, so a retry
   * re-matches the whole lookback in the order the first pass saw it.
   */
  fetchedRows: FetchedWindowRows[];
}

export interface FetchedWindowRows {
  window: { start: string; end: string };
  rows: ProviderTransaction[];
}

export interface SyncSession {
  /**
   * The session file's schema ({@link SESSION_SCHEMA_VERSION}, DECISIONS #125).
   * Written on every file since 2026-11; a file without it is version 1, today's shape. A file
   * from a newer version is refused on load and left as it is.
   */
  schemaVersion?: number;
  /** Session identifier, e.g. "2026-02-07T14-30-07_visaCal_7103" */
  id: string;
  /** ISO 8601 timestamp when the session was created */
  createdAt: string;
  /** Bank/card provider name */
  provider: string;
  /** YNAB budget ID this session was synced against (UUID or 'last-used'). Absent on legacy sessions. */
  budgetId?: string;
  /** YNAB account UUID */
  ynabAccountId: string;
  /** Human-readable YNAB account name */
  ynabAccountName: string;
  /** Date range used for fetching */
  fetchDateRange: { start: string; end: string };
  /** Summary statistics */
  stats: {
    totalFetched: number;
    matched: number;
    pendingMatches: number;
    new: number;
    skipped: number;
    /** Rows held back in `ignoredRows` (a Skip from an earlier review). Absent on sessions
     *  written before ignores existed. */
    ignored?: number;
  };
  /** New transactions to be reviewed and imported */
  newTransactions: SyncSessionCandidate[];
  /** Pending YNAB transactions to be updated */
  pendingUpdates: SyncSessionPendingUpdate[];
  /** Transactions that were skipped (with reason) */
  skippedTransactions: Array<{ transaction: ProviderTransaction; reason: string }>;
  /** Rows the user Skipped in an earlier review (the ledger's `ignored` list), held OUT of
   *  `newTransactions`/`pendingUpdates` so no counter, tab or import path sees them. Shown in a
   *  collapsed "Ignored" group; Un-ignore moves one back as `pending`. Fully built rows, so a
   *  restore needs no re-resolution. Absent on sessions written before ignores existed. */
  ignoredRows?: IgnoredRow[];
  /** Snapshot of non-hidden YNAB categories (grouped) */
  categories: SyncSessionCategory[];
  /** Payee-to-category mapping for auto-categorization */
  payeeCategoryMap: PayeeCategoryMapping[];
  /** Known YNAB payee names for autocomplete */
  existingPayees: string[];
  /** Current review status */
  status: SyncSessionStatus;
  /**
   * ISO 8601 time the review finished (`isSessionDone` became true: imported or closed). Set by
   * the import and close routes since 2026-11; the retention rule falls back to the file's
   * modification time without it (DECISIONS #125).
   */
  finishedAt?: string;
  /**
   * Whether this session's reconciliations and ignores reached the decisions ledger: written by
   * the close route, and by the import route after its captures (DECISIONS #134). A repeat close
   * of a finished session runs the capture again only when this is not `true`, so it can neither
   * lose a failed capture nor put back an ignore the person released since from a newer session.
   * Absent on files written before it existed; a repeat close then retries, as it always did.
   */
  ledgerCaptured?: boolean;
  /**
   * True when this session was closed automatically because a newer sync for the same account
   * superseded it (DECISIONS #1084). Tells the close route not to record its skipped rows as
   * ignores while still allowing reconciliation capture retries.
   */
  superseded?: boolean;
  /** Learned "how this payee is usually split" templates, mined from YNAB history at
   *  session-creation time. Optional so OLD session JSON (written before splits existed)
   *  round-trips unchanged instead of failing to parse. */
  splitShapes?: SplitShape[];
  /** The sync run that wrote this file, as the app's log names it (DECISIONS #173). Absent on
   *  files written before it was recorded, and on demo or test sessions no run wrote. */
  traceId?: string;
  jobId?: string;
  /** Which rule matched each bank row to its YNAB row, to explain a wrong match later. Absent on
   *  older files. Nothing in the app reads it. */
  matchedBy?: MatchedBy[];
  /** Every import of this session that reached its end, oldest first (DECISIONS #174), to explain
   *  a missing or a double row later. Absent before the first one and on older files. Nothing in
   *  the app reads it. */
  importAttempts?: ImportAttempt[];
  /** Present on a partly synced session so a retry can re-match all fetched bank rows together
   *  with the union of succeeded windows and verify the missing dates. */
  partialSync?: PartialSyncState;
  /** The partly synced session this retry completes, until the server has carried the edits saved
   *  to it meanwhile into this one and closed it: before any change here (DECISIONS #1088). */
  retryOf?: string;
}

/** What one press of Import did. */
export interface ImportAttempt {
  /** ISO 8601. */
  at: string;
  /** Its trace, as the app's log names it. */
  traceId?: string;
  /** YNAB's ids of the transactions it created in this account, or found an earlier, unanswered
   *  attempt had created. */
  created: string[];
  /** YNAB's ids of the transactions whose update YNAB accepted, one whose split did not land
   *  included. */
  updated: string[];
  /** The rows that were not imported: the text the person was shown, and its code
   *  (`error-codes.ts`). The row id `batch-create` stands for every new row sent, and `rowIds`
   *  names them. */
  errors: Array<{ rowId: string; rowIds?: string[]; code: ErrorCode; error: string }>;
}

/**
 * Where a session sits in its lifecycle.
 *
 * `closed` = the user finished the review without importing anything. It is distinct from
 * `imported` so the sessions list can say so honestly, but both mean "done" — use
 * {@link isSessionDone} rather than comparing to `'imported'`, so a new terminal state can
 * never be missed at one of the call sites. Closing decides nothing about the rows
 * themselves: whatever was not imported is offered again by the next sync.
 */
export type SyncSessionStatus = (typeof SYNC_SESSION_STATUSES)[number];

/**
 * Every status value — the SINGLE source of truth, used both for runtime validation (the
 * PATCH route's whitelist) and to derive the union above, so the two can never drift.
 */
export const SYNC_SESSION_STATUSES = [
  'pending_review',
  'partially_imported',
  'imported',
  'closed',
] as const;

/**
 * Every row review status — the SINGLE source of truth, same pattern as
 * {@link SYNC_SESSION_STATUSES} and {@link CATEGORY_SUGGESTION_SOURCES}: the runtime whitelist
 * (`sanitizeRowUpdate`, web/src/lib) and the derived union below can never drift apart. Before
 * this constant existed, `'pending' | 'approved' | 'skipped' | 'imported'` was declared inline
 * on both `SyncSessionCandidate.reviewStatus` and `SyncSessionPendingUpdate.reviewStatus` with
 * no runtime check anywhere — a row-PATCH body cast straight past it.
 */
export const REVIEW_STATUSES = ['pending', 'approved', 'skipped', 'imported'] as const;

export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/**
 * True when a session has no work left: it was imported, or the user closed it after
 * deciding against everything in it. Sessions that are done are excluded from the
 * dashboard's pending counts, the sync plan and `/review`.
 */
export function isSessionDone(status: SyncSessionStatus): boolean {
  return status === 'imported' || status === 'closed';
}

/**
 * Why an ignore was recorded, when it was not the user's own Skip. `duplicate_import_id`: the
 * import route marked the row skipped because YNAB refused its create as a duplicate import id,
 * which YNAB keeps after the transaction is deleted. Absent for a user Skip.
 */
export type IgnoreReason = 'duplicate_import_id';

/** Every {@link IgnoreReason} — the runtime whitelist the ledger's reader keeps. */
export const IGNORE_REASONS: readonly IgnoreReason[] = ['duplicate_import_id'];

/** A row held back from review because it was ignored before (a Skip, or `reason`) — see
 *  `SyncSession.ignoredRows`. */
export type IgnoredRow = (
  { side: 'new'; row: SyncSessionCandidate } | { side: 'pending'; row: SyncSessionPendingUpdate }
) & { reason?: IgnoreReason };

/**
 * A new transaction candidate for review in the web GUI
 */
export interface SyncSessionCandidate {
  /** Unique row identifier within the session */
  rowId: string;
  /** Original provider transaction */
  provider: ProviderTransaction;
  /** Cleaned-up suggested payee name */
  payeeName: string;
  /** Sync-resolved payee before any in-review edit (set on first payee edit). */
  resolvedPayeeName?: string;
  /** Whether payee was auto-resolved from known mappings */
  payeeAutoResolved: boolean;
  /** Provenance of payeeName. 'rule' = a provider rule rewrote a GENERIC bank
   *  description (e.g. a memo-extracted לטובת payee) — such rows are excluded from
   *  Alias capture on import: learning generic-description → specific-payee
   *  would mislabel OTHER transactions sharing that generic description. */
  payeeSource?: 'rule';
  /** Inter-account transfer target. When set, this row imports as a YNAB transfer
   *  (payee_id = transferPayeeId) with NO category, instead of an external payee. */
  transferPayeeId?: string | null;
  transferAccountId?: string | null;
  transferAccountName?: string | null;
  /** Category suggestion (null if none) */
  categorySuggestion: CategorySuggestion | null;
  /** Assigned category ID (null if not yet assigned) */
  categoryId: string | null;
  /** Assigned category name (null if not yet assigned) */
  categoryName: string | null;
  /** User-editable memo (initialized from provider.memo) */
  memo: string | null;
  /** The payee an AI agent proposed through the review MCP server, and why (DECISIONS #131).
   *  While `payeeName` still equals its `value`, review shows an "Agent" chip and the import
   *  never learns the payee as an alias. Written only by `applyRowPatch`'s agent branch. */
  agentPayee?: AgentFieldProposal;
  /** The memo an agent proposed, and why — same rule as `agentPayee`, display only. */
  agentMemo?: AgentFieldProposal;
  /** How many agent proposals changed this row (absent = none). An approval of a row that has one
   *  must name it (`RowUpdate.agentRevision`), so a tab that has not seen the agent's latest
   *  proposal cannot approve it (409 `STALE_ROW_MESSAGE`, DECISIONS #131). Written only by the
   *  agent branch of `applyRowPatch`. */
  agentRevision?: number;
  /** Review status */
  reviewStatus: ReviewStatus;
  /** Set by the import route when YNAB refused the create as a `duplicate_import_id` and the row
   *  was marked `skipped` for that reason. YNAB keeps an import id after its transaction is
   *  deleted, so such a row would come back as new on every sync: `ignoresForSession` records it
   *  as an ignore with `reason: 'duplicate_import_id'`, and review says why. */
  duplicateImportId?: true;
  /** Set by the import route on every row of a batch create that failed WITHOUT a definite answer
   *  from YNAB (a timeout, a network failure, a 5xx; `isYnabRefusal` is false): YNAB may have
   *  created the row before the answer was lost. A later import of the session holds such a row
   *  back when it has no import id (YNAB cannot recognise a second copy of it), and reads a
   *  duplicate-import-id answer for one that has an id as proof the earlier attempt created it.
   *  Removed once the row is imported; never patchable. */
  createOutcomeUnknown?: true;
  /** The user's DECISION to split this row across categories — drives approvability and the
   *  import payload. Deliberately a SEPARATE field from `splitSuggestion` below, mirroring the
   *  existing `categoryId` vs `categorySuggestion` idiom on this same type: collapsing the two
   *  would let a machine-generated split be bulk-approved/imported without anyone reviewing
   *  it, exactly the hazard `categoryId`/`categorySuggestion` already avoids for categories. */
  splitLines?: SplitLine[] | null;
  /** A pre-fill HINT from `buildSplitSuggestion` — NEVER importable on its own (see
   *  `splitLines` above). Opening the editor copies this into `splitLines`; nothing reads it
   *  at import time. */
  splitSuggestion?: SplitSuggestion | null;
}

/**
 * A pending YNAB transaction to be updated with provider data
 */
export interface SyncSessionPendingUpdate {
  /** Unique row identifier within the session */
  rowId: string;
  /** Original provider transaction */
  provider: ProviderTransaction;
  /** Existing pending YNAB transaction to update */
  ynabTransaction: YnabTransaction;
  /** Inter-account transfer target. When set, this row updates the YNAB tx into a transfer
   *  (payee_id = transferPayeeId) with NO category, instead of an external payee. */
  transferPayeeId?: string | null;
  transferAccountId?: string | null;
  transferAccountName?: string | null;
  /** Cleaned-up suggested payee name */
  payeeName: string;
  /** Sync-resolved payee before any in-review edit (set on first payee edit). */
  resolvedPayeeName?: string;
  /** Whether payee was auto-resolved from known mappings (present on rows from session-writer). */
  payeeAutoResolved?: boolean;
  /** Provenance of payeeName. 'rule' = provider-rule rewrite of a generic bank
   *  description — excluded from alias capture (see SyncSessionCandidate). */
  payeeSource?: 'rule';
  /** Category suggestion (null if none) */
  categorySuggestion: CategorySuggestion | null;
  /** Assigned category ID (null if not yet assigned) */
  categoryId: string | null;
  /** Assigned category name (null if not yet assigned) */
  categoryName: string | null;
  /** User-editable memo — the row's FINAL memo, written to YNAB on import when it differs from
   *  `ynabTransaction.memo`. Initialized from the YNAB memo when it has one, else `bankMemo`. */
  memo: string | null;
  /** The bank-side memo (a provider rule's extracted memo, else `provider.memo`), shown in
   *  review as a one-click alternative. Absent in files written before 2026-09-27; the web
   *  app's read path fills it (`healLegacyPendingMemos`), so a loaded non-imported row has it. */
  bankMemo?: string | null;
  /** An agent's proposed payee — see `SyncSessionCandidate.agentPayee` (DECISIONS #131). */
  agentPayee?: AgentFieldProposal;
  /** An agent's proposed memo — see `SyncSessionCandidate.agentMemo`. */
  agentMemo?: AgentFieldProposal;
  /** See `SyncSessionCandidate.agentRevision`. */
  agentRevision?: number;
  /** Review status */
  reviewStatus: ReviewStatus;
  /** The user's DECISION to split this row — see the identical field on `SyncSessionCandidate`
   *  for why this is separate from `splitSuggestion`. */
  splitLines?: SplitLine[] | null;
  /** A pre-fill HINT — see `SyncSessionCandidate.splitSuggestion`. */
  splitSuggestion?: SplitSuggestion | null;
  /** True when the EXISTING YNAB transaction is itself a split (or carries a category the
   *  budget can no longer accept), so we must NOT touch its categorization: sending a
   *  category_id here would either be rejected or silently overwrite the user's own
   *  sub-categories (see `isLockedSplit` in splits.ts). The row is still worth importing
   *  (payee/memo/approved), so `rowIsApprovable` accepts it WITHOUT a category when this is
   *  set. Computed ONCE at session-creation time, where the assignable-category snapshot is
   *  in hand — not recomputed at review time. */
  categoryLocked?: boolean;
}

/**
 * The fields the review UI can patch on a row (new or pending). Transfer fields are mutually
 * exclusive with the category: choosing a transfer clears categoryId/categoryName (to null).
 *
 * `categorySuggestion` is patchable so a category written by the UI can also say where it came
 * from — category propagation stamps a `session_learned` suggestion alongside the category it
 * fills. Callers that only set `categoryId`/`categoryName` leave the existing suggestion alone.
 *
 * `splitLines` is similarly exclusive with both (see `CLEAR_SPLIT`/`CLEAR_TRANSFER`/
 * `CLEAR_CATEGORY` in splits.ts). `splitSuggestion`/`categoryLocked` are server-derived and
 * deliberately NOT patchable here — the user never directly edits a hint or a lock flag.
 *
 * Because `splitLines` is typed `SplitLine[] | null` (not just `SplitLine[]`), a patch has
 * three distinct meanings: `{splitLines: [...]}` SETS the split, `{splitLines: null}` CLEARS
 * it, and omitting the key entirely means "don't touch this row's split state".
 *
 * `agentProposal` marks the patch as an AI agent's proposal (DECISIONS #131): `applyRowPatch`
 * then takes its agent branch, which accepts only `payeeName`, `categoryId` and `memo` beside it,
 * on a `pending` row only. The review screen never sends it. `agentPayee`/`agentMemo`/the row's
 * `agentRevision` are not patchable: only that branch writes them. `agentRevision` here is the
 * revision the screen saw, sent with an approval.
 */
export type RowUpdate = Partial<
  Pick<
    SyncSessionCandidate,
    | 'payeeName'
    | 'categoryId'
    | 'categoryName'
    | 'categorySuggestion'
    | 'memo'
    | 'reviewStatus'
    | 'transferPayeeId'
    | 'transferAccountId'
    | 'transferAccountName'
    | 'splitLines'
  >
> & {
  agentProposal?: AgentProposalMeta;
  /** The row's `agentRevision` as the screen that sends an approval rendered it. Read, never
   *  written onto the row; required to match when the row has one (DECISIONS #131). */
  agentRevision?: number;
};

/**
 * A provider-rules classification decision with transfer targets RESOLVED to ids
 * (the engine's `RowDirective` carries YNAB account NAMES; the wiring resolves
 * them via `resolveDirectives`). This is the shape `createSyncSession` consumes —
 * it lives here (not in `provider-rules.ts`) because `session-writer.ts` is
 * webpack-bundled by the web app and may only import directive types from this
 * module (already aliased in `web/next.config.ts`).
 *
 * Review-first: a `transfer` directive PRE-MARKS a review row as a transfer
 * (approvable-but-unapproved) — it never auto-imports anything.
 */
export type ResolvedRowDirective =
  | {
      kind: 'transfer';
      /** The target account's transfer_payee_id. */
      transferPayeeId: string;
      transferAccountId: string;
      transferAccountName: string;
    }
  | { kind: 'skip'; reason: string }
  | { kind: 'payee'; payee: string; memo?: string }
  | { kind: 'category'; categoryName: string; memo?: string }
  | { kind: 'regular'; memo?: string };

/**
 * A category group snapshot for the session (non-hidden categories only)
 */
export interface SyncSessionCategory {
  /** Category group display name */
  groupName: string;
  /** Category group UUID */
  groupId: string;
  /** Categories within this group */
  categories: Array<{ id: string; name: string; fullName: string }>;
}

/**
 * Body of a successful `POST /api/sessions/[id]/import` (the web import route). One
 * definition so the route, its tests and the import dialog cannot drift apart.
 */
export interface ImportRouteResponse {
  /** Rows of this session's account now in YNAB because of this import. Counts a row an earlier,
   *  unanswered attempt had already created (`createOutcomeUnknown`) once YNAB confirms it. */
  created: number;
  updated: number;
  errors: Array<{ rowId: string; error: string }>;
  duplicateImportIds: string[];
  /** Rows whose create YNAB silently dropped as a duplicate import_id — marked `skipped`,
   * never `imported`, and recorded as ignores. Derived from `duplicateImportIds` by
   * mapping each id back to the row that built it; a row an unanswered earlier attempt
   * created (`createOutcomeUnknown`) is imported instead and left out. */
  duplicateRowIds: string[];
  /** What the captures after the import have to tell the person (DECISIONS #134). Present only
   *  when there is something: a capture that failed, or a store file kept aside. */
  storeNotices?: StoreNotice[];
}

/**
 * Body of a successful `POST /api/sessions/[id]/close`. One definition for the route, its tests
 * and the review store.
 */
export interface CloseRouteResponse {
  status: SyncSessionStatus;
  /** Ledger entries written: reconciliations and ignores. */
  recorded: number;
  /** A ledger capture failed. The close still happened. */
  captureFailed: boolean;
  /** As on the import's answer (DECISIONS #134): present only when there is something to say. */
  storeNotices?: StoreNotice[];
  /** The session was already finished. */
  alreadyDone?: true;
}

/** Body of a successful `POST /api/sessions/[id]/ignored/[rowId]/restore` (Un-ignore). */
export interface RestoreRouteResponse {
  rowId: string;
  /** Which list the row belongs to: `newTransactions` or `pendingUpdates`. */
  side: 'new' | 'pending';
  /** `true`: the row is back in this review as `pending`. `false`: the review is finished, so
   *  only the ignore was released and the next sync offers the row (DECISIONS #134). */
  inReview: boolean;
}

/** The two single-document stores a review records into (DECISIONS #69). */
export type StoreName = 'ledger' | 'aliases';

/**
 * Something an import or a close must tell the person about a store it records into
 * (DECISIONS #134), which until then only the terminal and the log said:
 * - `capture-failed`: the store's file is there and could not be read (or written), so nothing
 *   was recorded in it. The file was not overwritten.
 * - `set-aside`: the file could not be used. It was moved, unchanged, to `keptPath`, and a new
 *   one was started.
 * - `before-drop`: the file held a part this build cannot use. It was copied to `keptPath`
 *   before the write that leaves that part out.
 * Never a file's content, and `keptPath` is relative to the project root, never absolute.
 */
export interface StoreNotice {
  store: StoreName;
  kind: 'capture-failed' | 'set-aside' | 'before-drop';
  /** The kept copy, relative to the project root (`data/backups/…`). Not on `capture-failed`. */
  keptPath?: string;
}
