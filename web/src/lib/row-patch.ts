import { isDeepStrictEqual } from 'node:util';
import {
  AGENT_CONFIDENCE_LEVELS,
  CATEGORY_CONFIDENCE_LEVELS,
  CATEGORY_SUGGESTION_SOURCES,
  isSessionDone,
} from '@sync/types';
import { composeRowUpdate, expectedTotalMilliunits } from '@sync/matcher';
import {
  disallowedCategoryName,
  findCategoryFullNameById,
  incomeOnlyMessage,
  selectableCategories,
} from '@sync/category-policy';
import { validateSplitLines, PENDING_SPLIT_CONVERSION_SUPPORTED } from '@sync/splits';
import { AGENT_SOURCE, hasUnsafeAgentText, STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import { normalizePayeeName } from '@sync/payee-names';
import type {
  AgentProposalMeta,
  CategoryConfidence,
  CategorySuggestion,
  CategorySuggestionSource,
  RowUpdate,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
} from '@sync/types';
import { ApiError } from './api-errors';
import { MAX_CATEGORY_NAME_LENGTH, MAX_ID_LENGTH, MAX_MEMO_LENGTH } from './sanitize-row-update';

/** The one 409 message for any edit of a finished session. */
export const FINISHED_MESSAGE = 'This review is finished';

/** The 409 for an edit of a row whose import got no answer (`createOutcomeUnknown`). */
export const UNCONFIRMED_EDIT_MESSAGE =
  "This row's first import may already be in YNAB, so it cannot be edited. Import again, or sync this account again.";

/** Throw the shared 409 when the session is done (imported or closed). */
export function assertSessionOpen(session: SyncSession): void {
  if (isSessionDone(session.status)) throw new ApiError(409, FINISHED_MESSAGE);
}

/**
 * Narrow an incoming `categorySuggestion` to exactly the {@link CategorySuggestion} fields.
 *
 * Whitelist it rather than letting arbitrary JSON into the session file. Anything malformed (or
 * an unknown source/confidence, or a text field over its size limit) becomes `null` = "no
 * suggestion", which every reader already handles; the category itself still lands. A too-long
 * field is dropped, never cut short.
 */
export function sanitizeCategorySuggestion(value: unknown): CategorySuggestion | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<CategorySuggestion>;

  if (typeof v.categoryId !== 'string' || typeof v.categoryName !== 'string') return null;
  if (v.categoryId.length > MAX_ID_LENGTH || v.categoryName.length > MAX_CATEGORY_NAME_LENGTH) {
    return null;
  }
  if (!CATEGORY_SUGGESTION_SOURCES.includes(v.source as CategorySuggestionSource)) return null;
  if (!CATEGORY_CONFIDENCE_LEVELS.includes(v.confidence as CategoryConfidence)) return null;
  // An agent's suggestion is never `high` (DECISIONS #131): that would take its row out of the
  // "needs review" tab. The agent branch never writes one; this stops any other caller.
  if (
    v.source === AGENT_SOURCE &&
    !(AGENT_CONFIDENCE_LEVELS as readonly string[]).includes(v.confidence as string)
  ) {
    return null;
  }
  const reason = typeof v.reason === 'string' ? v.reason : '';
  if (reason.length > MAX_MEMO_LENGTH) return null;

  return {
    categoryId: v.categoryId,
    categoryName: v.categoryName,
    source: v.source as CategorySuggestionSource,
    ...(v.source === 'rule' && (v.ruleKind === 'provider' || v.ruleKind === 'category')
      ? { ruleKind: v.ruleKind }
      : {}),
    confidence: v.confidence as CategoryConfidence,
    reason,
  };
}

type ReviewRow = SyncSessionCandidate | SyncSessionPendingUpdate;

/**
 * A row this module can patch — the fields common to `SyncSessionCandidate` and
 * `SyncSessionPendingUpdate` that `RowUpdate` is allowed to touch.
 */
type PatchableRow = Pick<
  ReviewRow,
  | 'payeeName'
  | 'resolvedPayeeName'
  | 'categoryId'
  | 'categoryName'
  | 'categorySuggestion'
  | 'memo'
  | 'reviewStatus'
  | 'transferPayeeId'
  | 'transferAccountId'
  | 'transferAccountName'
  | 'splitLines'
>;

/**
 * Apply a `RowUpdate` patch to a row IN PLACE, VERBATIM — the single allow-list, shared by both
 * the `newTransactions` and `pendingUpdates` branches. Previously this allow-list was
 * duplicated per branch; a field added to only one of the two copies would silently vanish on
 * save for the other row type.
 *
 * `categorySuggestion` goes through {@link sanitizeCategorySuggestion} rather than a plain
 * assignment — it is an object field, not a string.
 *
 * `splitLines` follows the same `undefined` = "don't touch" convention as every other field
 * here — but since it's `SplitLine[] | null`, `null` is a meaningful value (clears the split),
 * not an absence.
 *
 * Deliberately does NOT heal or demote — `updates` is expected to already be the output of
 * `composeRowUpdate` by the time it reaches here.
 */
export function applyRowUpdate<T extends PatchableRow>(target: T, updates: RowUpdate): void {
  if (updates.payeeName !== undefined) {
    if (
      target.resolvedPayeeName === undefined &&
      normalizePayeeName(updates.payeeName) !== normalizePayeeName(target.payeeName)
    ) {
      target.resolvedPayeeName = target.payeeName;
    }
    target.payeeName = updates.payeeName;
  }
  if (updates.categoryId !== undefined) target.categoryId = updates.categoryId;
  if (updates.categoryName !== undefined) target.categoryName = updates.categoryName;
  if (updates.categorySuggestion !== undefined)
    target.categorySuggestion = sanitizeCategorySuggestion(updates.categorySuggestion);
  if (updates.memo !== undefined) target.memo = updates.memo;
  if (updates.reviewStatus !== undefined) target.reviewStatus = updates.reviewStatus;
  if (updates.transferPayeeId !== undefined) target.transferPayeeId = updates.transferPayeeId;
  if (updates.transferAccountId !== undefined) target.transferAccountId = updates.transferAccountId;
  if (updates.transferAccountName !== undefined)
    target.transferAccountName = updates.transferAccountName;
  if (updates.splitLines !== undefined) target.splitLines = updates.splitLines;
}

const unknownCategory = () =>
  new ApiError(400, 'Unknown category', { problems: [{ kind: 'unknown_category' }] });

/** The person's text names the category, so the log gets one that does not. */
const incomeOnly = (category: string): ApiError =>
  new ApiError(
    400,
    incomeOnlyMessage(category),
    { problems: [{ kind: 'disallowed_category' }] },
    { logAs: 'An income-only category was set on an expense' }
  );

/**
 * Validate and apply ONE row patch to `session`, which MUST be the session handed to a
 * `mutateSession` callback: everything below judges the row as it stands under the lock, never
 * a copy read earlier (a concurrent edit, import or close could have changed it since).
 *
 * In order, each failure leaving `session` untouched:
 * 1. a finished session is immutable (409);
 * 2. the row must exist (404);
 * 3. a row already `imported` is immutable, even in a session still open (409), and a row whose
 *    import got no answer (`createOutcomeUnknown`) takes only a review-status change (409), an
 *    agent's proposal included;
 * 4. a patch carrying `agentProposal` takes the agent branch ({@link applyAgentProposal}) and
 *    nothing below;
 * 5. the category policy, the picker's category set and the split rules (400);
 * 6. `composeRowUpdate` (heal a stale transfer label, demote an approved row the patch made
 *    un-approvable) and the write.
 *
 * The income-only policy is enforced here, at write time, so a disallowed category never
 * reaches the session file. Splits: a hand-rolled curl must not write an unbalanced
 * split, a line with no category, or (while `PENDING_SPLIT_CONVERSION_SUPPORTED` is false)
 * convert a pending row into one.
 *
 * "Known category" = an id the review screen's picker could have offered, i.e. one in the
 * session's own snapshot minus YNAB's unassignable internals (`selectableCategories`, what
 * `CategoryPicker` renders). Only an id the patch NEWLY introduces is checked: a row may already
 * carry a category the snapshot no longer lists, and a patch that leaves it alone must still
 * work. An empty snapshot means "unknown" (older sessions, a failed category fetch) and checks
 * nothing, the same doctrine as the rest of `category-policy.ts`.
 */
export function applyRowPatch(
  session: SyncSession,
  rowId: string,
  updates: RowUpdate,
  undoIfUnchanged?: unknown
): ReviewRow {
  assertSessionOpen(session);

  const newTx = session.newTransactions.find((t) => t.rowId === rowId);
  const pendingTx = session.pendingUpdates.find((t) => t.rowId === rowId);
  const row = newTx ?? pendingTx;
  if (!row) throw new ApiError(404, 'Transaction not found in session');

  if (row.reviewStatus === 'imported')
    throw new ApiError(409, 'This transaction is already imported');

  // Another tab can edit even a skipped row between the screen's check and this locked read.
  if (undoIfUnchanged !== undefined && !isDeepStrictEqual(row, undoIfUnchanged)) {
    throw new ApiError(409, STALE_ROW_MESSAGE);
  }

  // A batch create that carried this row got no answer, so YNAB may already hold the row
  // as it was then sent. Any edit now would show in review (and be learned as an alias once the
  // retry confirms it) while YNAB kept the old values; worse, a switch between transfer and
  // regular. Only the review status may change until the row is settled. It runs BEFORE the
  // agent branch, so an agent's proposal on such a row is refused here too (DECISIONS #131).
  // `agentRevision` is what the screen saw, sent with an approval, not an edit of the row.
  const changesMoreThanStatus = Object.entries(updates).some(
    ([key, value]) => key !== 'reviewStatus' && key !== 'agentRevision' && value !== undefined
  );
  if ('createOutcomeUnknown' in row && row.createOutcomeUnknown && changesMoreThanStatus) {
    throw new ApiError(409, UNCONFIRMED_EDIT_MESSAGE);
  }

  if (updates.agentProposal !== undefined) {
    return applyAgentProposal(session, row, updates, updates.agentProposal);
  }

  // A tab that has not seen the agent's latest proposal on this row may not approve it: the
  // approval must name the row's `agentRevision` (DECISIONS #131). A row no agent changed has none
  // and approves as before.
  if (
    updates.reviewStatus === 'approved' &&
    row.reviewStatus !== 'approved' &&
    (row.agentRevision ?? 0) > 0 &&
    updates.agentRevision !== row.agentRevision
  ) {
    throw new ApiError(409, STALE_ROW_MESSAGE);
  }

  const offered = new Set(
    selectableCategories(session.categories).flatMap((g) => g.categories.map((c) => c.id))
  );
  const knownCategory = (id: string, alreadyOnRow: boolean) =>
    alreadyOnRow || offered.size === 0 || offered.has(id);

  if (updates.categoryId != null) {
    const bad = disallowedCategoryName(
      { categoryId: updates.categoryId, categoryName: updates.categoryName ?? null },
      row.provider.amount,
      session.categories
    );
    if (bad) {
      throw incomeOnly(bad);
    }
    if (!knownCategory(updates.categoryId, updates.categoryId === row.categoryId)) {
      throw unknownCategory();
    }
  }

  if (updates.splitLines != null) {
    if (pendingTx && !PENDING_SPLIT_CONVERSION_SUPPORTED) {
      throw new ApiError(
        400,
        'Converting an existing pending transaction into a split is not supported.'
      );
    }

    const validation = validateSplitLines(updates.splitLines, expectedTotalMilliunits(row), {
      categories: session.categories,
    });
    if (!validation.ok) {
      throw new ApiError(400, 'Invalid split lines', { problems: validation.problems });
    }

    const onRow = new Set((row.splitLines ?? []).map((l) => l.categoryId));
    for (const line of updates.splitLines) {
      if (line.categoryId !== null && !knownCategory(line.categoryId, onRow.has(line.categoryId))) {
        throw unknownCategory();
      }
    }
  }

  applyRowUpdate(row, composeRowUpdate(row, updates, { categories: session.categories }));
  return row;
}

/** The fields an agent's proposal may carry beside its `agentProposal` marker. */
const AGENT_PROPOSAL_FIELDS: ReadonlySet<string> = new Set([
  'payeeName',
  'categoryId',
  'memo',
  'agentProposal',
]);

/** Fixed texts of the agent branch's refusals (DECISIONS #131); the review MCP server shows them. */
export const AGENT_MESSAGES = {
  fields: 'An agent proposal may set only the payee, the category and the memo',
  nothing: 'An agent proposal must set the payee, the category or the memo',
  notPending: 'An agent may propose only on a row that is still pending review',
  clears: 'An agent proposal cannot clear the payee, the category or the memo',
  unsafeText:
    'An agent proposal cannot carry control characters, line separators or direction overrides',
  transfer: 'This row is a transfer: an agent may not change its payee or its category',
  noSingleCategory: 'This row is a split: an agent may not give it a single category',
} as const;

/**
 * The agent branch of {@link applyRowPatch} (DECISIONS #131): an AI agent, through the review
 * MCP server, PROPOSES a payee, a category and/or a memo. It can never decide anything:
 *
 * - only `payeeName`, `categoryId` and `memo` may travel with the marker (400), so a proposal
 *   never sets a review status, a split, a transfer target or a suggestion of its own;
 * - only a `pending` row takes one (409): never an approved, skipped or imported row, so a
 *   proposal can neither undo a person's decision nor demote an approved row;
 * - it sets, never clears (400), and never touches a transfer's payee or category, nor gives a
 *   split (or a locked existing split) a single category (409);
 * - the category must be one the session's snapshot offers, even when that snapshot is empty
 *   (400, the picker's set, no "unknown snapshot" pass), and the income-only rule applies (400,
 *   the same text the review screen shows);
 * - `categoryName` is the snapshot's full name for that id, never the caller's.
 *
 * Every check runs before anything changes. A field whose proposed value equals the row's is left
 * alone and unmarked, so a repeated proposal changes nothing and an agent that agrees with the
 * sync's own suggestion does not take it over. Each field that does change is recorded: the
 * category as a `categorySuggestion` with `source: 'agent'` and the agent's confidence (never
 * `high`) and reason, the payee and the memo as `agentPayee` / `agentMemo` (see
 * `src/sync/agent-proposal.ts` for how review and the import read them).
 */
function applyAgentProposal(
  session: SyncSession,
  row: ReviewRow,
  updates: RowUpdate,
  meta: AgentProposalMeta
): ReviewRow {
  const extra = Object.entries(updates)
    .filter(([key, value]) => value !== undefined && !AGENT_PROPOSAL_FIELDS.has(key))
    .map(([key]) => key);
  if (extra.length > 0) {
    throw new ApiError(400, AGENT_MESSAGES.fields, {
      problems: extra.map((field) => ({ kind: 'not_an_agent_field', field })),
    });
  }
  const { payeeName, categoryId, memo } = updates;
  if (payeeName === undefined && categoryId === undefined && memo === undefined) {
    throw new ApiError(400, AGENT_MESSAGES.nothing);
  }
  if (row.reviewStatus !== 'pending') throw new ApiError(409, AGENT_MESSAGES.notPending);
  // Sets, never clears: an empty or whitespace-only memo would wipe the bank's memo too.
  if (payeeName?.trim() === '' || categoryId === null || memo === null || memo?.trim() === '') {
    throw new ApiError(400, AGENT_MESSAGES.clears);
  }
  const unsafe = (
    [
      ['payeeName', payeeName],
      ['memo', memo],
      ['agentProposal.reason', meta.reason],
    ] as const
  ).filter(([, text]) => typeof text === 'string' && hasUnsafeAgentText(text));
  if (unsafe.length > 0) {
    throw new ApiError(400, AGENT_MESSAGES.unsafeText, {
      problems: unsafe.map(([field]) => ({ kind: 'unsafe_text', field })),
    });
  }

  const isTransfer = !!row.transferPayeeId;
  if (isTransfer && (payeeName !== undefined || categoryId !== undefined)) {
    throw new ApiError(409, AGENT_MESSAGES.transfer);
  }

  const patch: RowUpdate = {};
  if (categoryId !== undefined) {
    const locked = 'categoryLocked' in row && row.categoryLocked === true;
    if (locked || (row.splitLines?.length ?? 0) > 0) {
      throw new ApiError(409, AGENT_MESSAGES.noSingleCategory);
    }
    const fullName = findCategoryFullNameById(categoryId, selectableCategories(session.categories));
    if (fullName === null) throw unknownCategory();
    const bad = disallowedCategoryName(
      { categoryId, categoryName: fullName },
      row.provider.amount,
      session.categories
    );
    if (bad) {
      throw incomeOnly(bad);
    }
    if (categoryId !== row.categoryId) {
      patch.categoryId = categoryId;
      patch.categoryName = fullName;
      patch.categorySuggestion = {
        categoryId,
        categoryName: fullName,
        source: AGENT_SOURCE,
        confidence: meta.confidence,
        reason: meta.reason,
      };
    }
  }
  const newPayee = payeeName !== undefined && payeeName !== row.payeeName ? payeeName : null;
  const newMemo = memo !== undefined && memo !== row.memo ? memo : null;
  if (newPayee !== null) patch.payeeName = newPayee;
  if (newMemo !== null) patch.memo = newMemo;

  // A suggestion the sync made for the EARLIER payee (its history, an alias) no longer speaks for
  // the agent's: keep it, at no more than the agent's confidence, and say what it was for.
  const kept = row.categorySuggestion;
  if (
    newPayee !== null &&
    patch.categorySuggestion === undefined &&
    kept &&
    kept.source !== AGENT_SOURCE
  ) {
    const reason = `For the earlier payee "${row.payeeName}", before an agent changed it: ${kept.reason}`;
    patch.categorySuggestion = {
      ...kept,
      confidence: lowerConfidence(kept.confidence, meta.confidence),
      reason: reason.length <= MAX_MEMO_LENGTH ? reason : kept.reason,
    };
  }

  const changed = Object.keys(patch).length > 0;
  applyRowUpdate(row, composeRowUpdate(row, patch, { categories: session.categories }));
  if (newPayee !== null) row.agentPayee = { value: newPayee, reason: meta.reason };
  if (newMemo !== null) row.agentMemo = { value: newMemo, reason: meta.reason };
  // Every proposal that changed something counts, so an approval from a screen that has not seen
  // it is refused (the stale-tab check in `applyRowPatch`).
  if (changed) row.agentRevision = (row.agentRevision ?? 0) + 1;
  return row;
}

const CONFIDENCE_RANK: Record<CategoryConfidence, number> = { low: 0, medium: 1, high: 2 };

/** The lower of two confidences. */
function lowerConfidence(a: CategoryConfidence, b: CategoryConfidence): CategoryConfidence {
  return CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b;
}
