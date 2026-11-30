/**
 * Pure presentational helpers for the review table rows/cells.
 *
 * Kept dependency-free in `src/sync` so the single-session review table AND the
 * Multi-account table can reuse them — and so they are unit-testable
 * with the existing Jest suite (`npm run test:sync`). No React, no imports →
 * no `web/next.config.ts` alias needed (same pattern as `session-card-view.ts`).
 *
 * The matching CSS classes live in `web/src/app/globals.css` (the foundation styles):
 * the `cf-meter` / `cf-*` confidence meter, the `conf-edge` / `row-confidence-*`
 * edge bars. Chip and amount colours are applied in the TSX. An amount's text comes from
 * `money-format.ts`, the one module that makes it (DECISIONS #136).
 */

const ISO_DATE = /^\d{4}-(\d{2})-(\d{2})/;

/**
 * Shorten a `YYYY-MM-DD` (or full ISO datetime) to `MM-DD` for the compact date
 * column. Anything that isn't a leading ISO date is returned unchanged (guard).
 */
export function formatReviewDate(iso: string): string {
  const m = ISO_DATE.exec(iso);
  return m ? `${m[1]}-${m[2]}` : iso;
}

export type SourceChipVariant = 'history' | 'ai' | 'manual' | 'none';
export type SourceChipIcon = 'sparkle' | 'history' | null;

export interface SourceChip {
  label: string;
  variant: SourceChipVariant;
  icon: SourceChipIcon;
}

/**
 * Map a `CategorySuggestion.source` to the category-cell source chip
 * (label + variant + icon). Mirrors the original `StatusBadge` switch so
 * existing rows are unchanged, and adds the icon + the rose "Needs category"
 * state for a null/unknown source. React-free: the component turns
 * `variant`→className and `icon`→a lucide element.
 */
export function sourceChip(source: string | null | undefined): SourceChip {
  switch (source) {
    case 'payee_history':
      return { label: 'History', variant: 'history', icon: 'history' };
    case 'business_name':
    case 'provider_category':
    case 'web_search':
    case 'fuzzy_match':
      return { label: 'AI', variant: 'ai', icon: 'sparkle' };
    case 'manual':
      return { label: 'Manual', variant: 'manual', icon: null };
    case 'rule':
      // Pre-assigned by a provider rule (config-driven) — neutral chip, like Manual.
      return { label: 'Rule', variant: 'manual', icon: null };
    case 'session_learned':
      // Copied from a row the user categorized + approved earlier in THIS review
      // (category propagation). Neutral chip: the decision was the user's, not a guess.
      return { label: 'Same payee', variant: 'manual', icon: null };
    case 'agent':
      // Proposed by an AI agent through the review MCP server (DECISIONS #131). Neutral, like
      // Rule: a person has not decided it yet, and the chip says only where it came from.
      return { label: 'Agent', variant: 'manual', icon: null };
    default:
      return { label: 'Needs category', variant: 'none', icon: null };
  }
}

/**
 * What the category-source chip should say for a row's CURRENT state — derived
 * from the live `categoryId`, not from the immutable auto-suggestion alone.
 * `sourceChip` above maps a suggestion SOURCE to chip visuals; this decides
 * WHICH source (if any) still describes the row:
 *
 * - no `categoryId` → `source: undefined` → the rose "Needs category" chip.
 *   A suggestion that was not applied (or was cleared as unassignable) is not
 *   a categorization, so it earns no chip of its own.
 * - `categoryId` equals the suggestion's → the suggestion still describes the
 *   row: its source chip (History / Rule / Same payee) + reason tooltip.
 * - `categoryId` set otherwise (picked with no suggestion, or overriding one)
 *   → the neutral "Manual" chip, no tooltip — the old suggestion's source and
 *   reason no longer describe what's on the row.
 *
 * Fixes the review-screen bug where a hand-categorized row kept advertising
 * "Needs category" forever (the chip read only `categorySuggestion?.source`),
 * and its mirror: an overridden row kept its stale "History" chip + tooltip.
 * Takes a structural suggestion shape so this file stays import-free.
 */
export function categoryChip(
  categoryId: string | null,
  suggestion: { categoryId: string; source: string; reason: string } | null | undefined
): { source: string | undefined; reason: string | undefined } {
  if (!categoryId) return { source: undefined, reason: undefined };
  if (suggestion?.categoryId === categoryId) {
    return { source: suggestion.source, reason: suggestion.reason };
  }
  return { source: 'manual', reason: undefined };
}

/**
 * The `cf-*` wrapper class for the confidence meter (`.cf-meter`). globals.css
 * colours the three `<i>` bars based on this ancestor class. Null/unknown
 * confidence → `cf-none` (greyed meter).
 */
export function confidenceMeterClass(
  confidence: 'high' | 'medium' | 'low' | null | undefined
): 'cf-high' | 'cf-medium' | 'cf-low' | 'cf-none' {
  switch (confidence) {
    case 'high':
      return 'cf-high';
    case 'medium':
      return 'cf-medium';
    case 'low':
      return 'cf-low';
    default:
      return 'cf-none';
  }
}

export interface PendingCorrection {
  /** The YNAB row's date the import will replace with the bank's (`YYYY-MM-DD`). */
  dateWas?: string;
  /** True when the import will replace the YNAB row's amount with the bank's. */
  amountDiffers: boolean;
}

/**
 * What importing a pending update will correct on the existing YNAB row, so review shows what
 * the bank's date and amount replace. `writesBankTruth` is the caller's verdict from matcher's
 * `writesBankTruth` — the SAME rule the update builders apply (this module stays import-free) —
 * and when it is false nothing moves.
 */
export function pendingCorrection(input: {
  bankDate: string;
  /** The bank amount already in milliunits (`toMilliunits` — this module stays import-free). */
  bankAmountMilli: number;
  ynabDate: string;
  ynabAmountMilli: number;
  writesBankTruth: boolean;
}): PendingCorrection {
  if (!input.writesBankTruth) return { amountDiffers: false };
  return {
    ...(input.ynabDate !== input.bankDate ? { dateWas: input.ynabDate } : {}),
    amountDiffers: input.bankAmountMilli !== input.ynabAmountMilli,
  };
}

export interface MemoHint {
  label: 'bank' | 'YNAB';
  value: string;
}

/**
 * The memo a pending row does NOT currently carry, offered one click away. A pending row's memo
 * starts from the YNAB memo (else the bank's). The YNAB memo is offered first whenever the row
 * shows anything else — the owner's note is the one worth restoring; the bank memo is offered
 * while the row shows the YNAB memo (or YNAB has none).
 */
export function pendingMemoHint(input: {
  memo: string | null;
  bankMemo: string | null | undefined;
  ynabMemo: string | null | undefined;
}): MemoHint | null {
  const memo = blankToNull(input.memo);
  const bank = blankToNull(input.bankMemo);
  const ynab = blankToNull(input.ynabMemo);
  if (ynab && ynab !== memo) return { label: 'YNAB', value: ynab };
  if (bank && bank !== memo) return { label: 'bank', value: bank };
  return null;
}

/** Shown on a row the import route held back; the route's own error says the same. */
export const HELD_UNCONFIRMED_NOTE =
  'Held back: the last import got no answer from YNAB, which may already have this row, so it cannot be edited. Sync this account again to check.';

/** Shown on a row with an import id that an unanswered import carried: importing again
 *  settles it, and until then it cannot be edited (the row PATCH answers 409). */
export const UNCONFIRMED_NOTE =
  'The last import got no answer from YNAB, which may already have this row, so it cannot be edited. Import again to settle it, or sync this account again.';

/** Shown on a row the import skipped because YNAB refused its import id as a duplicate, and on
 *  that row under "Ignored" after the next sync. Says what to do next. */
export const DUPLICATE_IMPORT_ID_NOTE =
  'YNAB already has this import id; the original may have been deleted in YNAB. If it should exist, enter it in YNAB by hand (Un-ignore and import would be refused again); the next sync then matches it.';

/**
 * The line review shows under a new row whose place the import route decided, or `null`.
 *
 * - A row the import marked skipped because YNAB refused its create as a duplicate import id
 *   (`duplicateImportId`). YNAB keeps an import id after its transaction is deleted, and the row
 *   is now ignored rather than offered on every sync, so review says why.
 * - A row from a batch create YNAB never answered (`createOutcomeUnknown`) cannot be edited until
 *   it is settled. One with no import id is held back by every later import of the session: YNAB
 *   may already have it and cannot recognise a second copy. One WITH an import id is settled by
 *   importing again. `hasImportId` is the caller's verdict from matcher's `generateImportId`, the
 *   route's own rule (this module stays import-free).
 */
export function importOutcomeNote(input: {
  reviewStatus: string;
  duplicateImportId?: boolean | undefined;
  createOutcomeUnknown?: boolean | undefined;
  hasImportId: boolean;
}): string | null {
  if (input.reviewStatus === 'imported') return null;
  if (input.duplicateImportId) return DUPLICATE_IMPORT_ID_NOTE;
  if (input.createOutcomeUnknown) {
    return input.hasImportId ? UNCONFIRMED_NOTE : HELD_UNCONFIRMED_NOTE;
  }
  return null;
}

/**
 * Whether review offers no control at all on a row: every row of a finished review
 * (`sessionDone`, from `isSessionDone`), and an imported row in any review. The server refuses an
 * edit or a status change on both (DECISIONS #71), so a control there could only be refused.
 * Wider than the unconfirmed-import lock, which still lets the row's status change.
 */
export function rowIsReadOnly(reviewStatus: string, sessionDone: boolean): boolean {
  return sessionDone || reviewStatus === 'imported';
}

/** What a read-only row's actions cell says in place of Approve and Ignore. */
export function readOnlyRowLabel(reviewStatus: string): string {
  switch (reviewStatus) {
    case 'imported':
      return 'Imported';
    case 'skipped':
      return 'Ignored';
    case 'approved':
      return 'Not imported';
    default:
      return 'Not triaged';
  }
}

// A local copy of matcher's `nonBlank` — this module stays import-free (see its header).
function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed;
}
