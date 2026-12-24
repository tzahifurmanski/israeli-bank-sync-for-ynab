import { AGENT_CONFIDENCE_LEVELS } from '@sync/types';
import type {
  AgentConfidence,
  CategorySuggestion,
  ReviewStatus,
  RowUpdate,
  SplitLine,
} from '@sync/types';

/**
 * Size limits on client-supplied text. A value over its limit is REJECTED (400), never cut
 * short: a silently truncated payee or memo would be written to YNAB looking deliberate.
 * Defined once, here, and shared by `sanitizeCategorySuggestion` and the bulk route.
 */
export const MAX_PAYEE_NAME_LENGTH = 200;
export const MAX_MEMO_LENGTH = 500;
export const MAX_CATEGORY_NAME_LENGTH = 200;
/** Any id string: category, transfer payee/account, split line, row. */
export const MAX_ID_LENGTH = 64;
export const MAX_SPLIT_LINES = 50;
export const MAX_BULK_ROW_IDS = 5000;

/**
 * The review statuses a client may SET. `imported` is deliberately absent: only the import
 * route, after YNAB accepted the row, may say so. Letting a client write it would make the
 * ledger capture record a reconciliation that never happened.
 */
export const CLIENT_REVIEW_STATUSES = [
  'pending',
  'approved',
  'skipped',
] as const satisfies readonly ReviewStatus[];

export type SanitizedRowUpdate =
  | { ok: true; update: RowUpdate; undoIfUnchanged?: Record<string, unknown> }
  | { ok: false; problems: string[] };

const isString = (v: unknown): v is string => typeof v === 'string';
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';
const within = (v: string | null, max: number): boolean => v === null || v.length <= max;

/** Narrow to a plain JSON object — not `null`, not an array. Shared with the bulk route so
 *  both callers reject a JSON array/primitive body the same way. */
export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function isSplitLine(v: unknown): v is SplitLine {
  if (!isPlainObject(v)) return false;
  return (
    isString(v.lineId) &&
    typeof v.amount === 'number' &&
    Number.isFinite(v.amount) &&
    isNullableString(v.categoryId) &&
    isNullableString(v.categoryName) &&
    isNullableString(v.memo) &&
    within(v.lineId, MAX_ID_LENGTH) &&
    within(v.categoryId, MAX_ID_LENGTH) &&
    within(v.categoryName, MAX_CATEGORY_NAME_LENGTH) &&
    within(v.memo, MAX_MEMO_LENGTH)
  );
}

/** Rebuild a validated split line field-by-field — never spread the source object. A line
 *  that passes `isSplitLine` may still carry extra keys (e.g. a client-added `evil` field);
 *  spreading it through would leak those onto disk exactly like an un-checked top-level key
 *  would, which is the whole thing this module exists to prevent. */
function toSplitLine(v: SplitLine): SplitLine {
  return {
    lineId: v.lineId,
    amount: v.amount,
    categoryId: v.categoryId,
    categoryName: v.categoryName,
    memo: v.memo,
  };
}

const isClientReviewStatus = (v: unknown): v is ReviewStatus =>
  isString(v) && (CLIENT_REVIEW_STATUSES as readonly string[]).includes(v);

const isAgentConfidence = (v: unknown): v is AgentConfidence =>
  isString(v) && (AGENT_CONFIDENCE_LEVELS as readonly string[]).includes(v);

/** A row's agent revision as a client may send it: a whole number, 0 or more. Shared with the
 *  bulk route's `agentRevisions` map. */
export const isAgentRevision = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A suggestion's text fields are all within their limits (shape is checked by the writer). */
function suggestionFitsLimits(v: Record<string, unknown>): boolean {
  const fits = (x: unknown, max: number) => typeof x !== 'string' || x.length <= max;
  return (
    fits(v.categoryId, MAX_ID_LENGTH) &&
    fits(v.categoryName, MAX_CATEGORY_NAME_LENGTH) &&
    fits(v.reason, MAX_MEMO_LENGTH)
  );
}

/**
 * Parse an untrusted row-PATCH body into a `RowUpdate` — the allow-list the PATCH route used
 * to CAST past. Every field is checked against its declared type (nullable exactly
 * where the row type is nullable — `payeeName`/`reviewStatus` are NOT nullable on
 * `SyncSessionCandidate`/`SyncSessionPendingUpdate`, so neither accepts `null` here),
 * `reviewStatus` against `CLIENT_REVIEW_STATUSES` (the statuses a client may set, a subset of `REVIEW_STATUSES` in `src/sync/types.ts`; never `imported`),
 * `splitLines` structurally only — balance/category-policy/pending-conversion checks stay with
 * `validateSplitLines` downstream, so it keeps reporting its own `malformed_amount` /
 * `unbalanced` / `missing_category` problem kinds against a session it has to load anyway —
 * `categorySuggestion` is likewise checked structurally only (object or null); its deep shape
 * (valid `source`/`confidence`, string `categoryId`/`categoryName`) is enforced downstream by
 * `sanitizeCategorySuggestion` in `web/src/lib/row-patch.ts` on write. And unknown keys
 * (`splitSuggestion`, `categoryLocked`, `provider`, ...) are silently dropped rather than
 * rejected, since `RowUpdate` never accepts them from a client in the first place — a validated
 * `splitLines` entry is also rebuilt field-by-field (`toSplitLine`) rather than passed through,
 * so an unknown key nested INSIDE a line is dropped the same way.
 *
 * Problems always name the FIELD, never the offending value — a value could carry attacker
 * input (e.g. `reviewStatus: '<script>...'`) that a naive "expected X, got <value>" message
 * would reflect straight back into the response body.
 */
export function sanitizeRowUpdate(body: unknown): SanitizedRowUpdate {
  if (!isPlainObject(body)) return { ok: false, problems: ['body: expected a JSON object'] };

  const problems: string[] = [];
  const update: RowUpdate = {};

  const has = (key: string) => key in body && body[key] !== undefined;

  if (has('payeeName')) {
    if (!isString(body.payeeName)) problems.push('payeeName: expected a string');
    else if (body.payeeName.length > MAX_PAYEE_NAME_LENGTH)
      problems.push(`payeeName: at most ${MAX_PAYEE_NAME_LENGTH} characters`);
    else update.payeeName = body.payeeName;
  }
  const stringFields = [
    ['categoryId', MAX_ID_LENGTH],
    ['categoryName', MAX_CATEGORY_NAME_LENGTH],
    ['memo', MAX_MEMO_LENGTH],
    ['transferPayeeId', MAX_ID_LENGTH],
    ['transferAccountId', MAX_ID_LENGTH],
    ['transferAccountName', MAX_CATEGORY_NAME_LENGTH],
  ] as const;
  for (const [key, max] of stringFields) {
    if (!has(key)) continue;
    const v = body[key];
    if (!isNullableString(v)) problems.push(`${key}: expected a string or null`);
    else if (!within(v, max)) problems.push(`${key}: at most ${max} characters`);
    else update[key] = v;
  }
  if (has('reviewStatus')) {
    if (isClientReviewStatus(body.reviewStatus)) update.reviewStatus = body.reviewStatus;
    else problems.push(`reviewStatus: expected one of ${CLIENT_REVIEW_STATUSES.join(', ')}`);
  }
  if (has('categorySuggestion')) {
    const v = body.categorySuggestion;
    if (v !== null && !isPlainObject(v))
      problems.push('categorySuggestion: expected an object or null');
    else if (v !== null && !suggestionFitsLimits(v))
      problems.push('categorySuggestion: a field is too long');
    else update.categorySuggestion = v as CategorySuggestion | null;
  }
  if (has('splitLines')) {
    const v = body.splitLines;
    if (v === null) {
      update.splitLines = null;
    } else if (Array.isArray(v) && v.length > MAX_SPLIT_LINES) {
      problems.push(`splitLines: at most ${MAX_SPLIT_LINES} lines`);
    } else if (Array.isArray(v) && v.every(isSplitLine)) {
      update.splitLines = v.map(toSplitLine);
    } else {
      problems.push('splitLines: expected null or an array of split lines (text within limits)');
    }
  }
  // The agent revision the screen rendered, sent with an approval (DECISIONS #131).
  if (has('agentRevision')) {
    if (!isAgentRevision(body.agentRevision)) {
      problems.push('agentRevision: expected a whole number, 0 or more');
    } else {
      update.agentRevision = body.agentRevision;
    }
  }
  // An agent's proposal marker (DECISIONS #131). Only its own two fields are checked here; which
  // OTHER fields may travel with it, and on which rows, is `applyRowPatch`'s agent branch's call,
  // made under the session lock against the row as it stands.
  if (has('agentProposal')) {
    const v = body.agentProposal;
    if (!isPlainObject(v)) {
      problems.push('agentProposal: expected an object');
    } else if (!isString(v.reason) || v.reason.trim() === '') {
      problems.push('agentProposal.reason: expected a non-empty string');
    } else if (v.reason.length > MAX_MEMO_LENGTH) {
      problems.push(`agentProposal.reason: at most ${MAX_MEMO_LENGTH} characters`);
    } else if (!isAgentConfidence(v.confidence)) {
      problems.push(
        `agentProposal.confidence: expected one of ${AGENT_CONFIDENCE_LEVELS.join(', ')}`
      );
    } else {
      update.agentProposal = { reason: v.reason, confidence: v.confidence };
    }
  }

  if (has('undoIfUnchanged')) {
    if (!isPlainObject(body.undoIfUnchanged)) problems.push('undoIfUnchanged: expected a row');
    else if (problems.length === 0)
      return { ok: true, update, undoIfUnchanged: body.undoIfUnchanged };
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, update };
}
