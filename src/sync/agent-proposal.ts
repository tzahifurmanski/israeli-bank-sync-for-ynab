/**
 * What an AI agent proposed on a review row, whether the row still shows it, and what that means
 * for approval (DECISIONS #131).
 *
 * The review MCP server (`mcp-servers/review`) lets an agent PROPOSE a payee, a category and a
 * memo on a row that is still `pending`. The row-patch path's agent branch
 * (`applyRowPatch` in web/src/lib/row-patch.ts) records each value it wrote: the category as a
 * `categorySuggestion` with `source: 'agent'`, the payee and the memo as `agentPayee` /
 * `agentMemo`, and it counts the proposals that changed something in `agentRevision`. A field is
 * the agent's while the row's LIVE value equals the recorded one, the same way `categoryChip`
 * judges a suggestion by the live `categoryId`: a person who changes the field makes it theirs,
 * and nothing has to be cleared for that to hold.
 *
 * Readers:
 * - the review screen: the neutral "Agent" chip beside the payee and the memo;
 * - the import route, which never learns an agent's payee as an alias. A person makes an agent's
 *   payee learnable by changing it; approving the row does not (the decision says why);
 * - {@link isTrustedSuggestion}, THE rule for "the sync's suggestion may be acted on with no
 *   person looking": "Approve auto-categorized" (`isAutoApprovable`) and the "Needs review" tab
 *   (`tabPredicate`) both go through it, so a row an agent touched is never approved unseen.
 *   `src/ci/trusted-suggestion-rule.test.ts` fails on a `'high'` comparison anywhere else.
 *
 * Import-free (structural shapes only), so it reaches client bundles; `matcher.ts` and
 * `review-merge.ts` import it, so it has a `.js→.ts` alias in `web/next.config.ts`.
 */

/** The `categorySuggestion.source` an agent's category proposal carries. */
export const AGENT_SOURCE = 'agent' as const;

/**
 * The fixed text of the 409 for an approval sent from a screen that has not seen the agent's
 * latest proposal on the row (its `agentRevision` differs). The review screen reloads the session
 * when it gets it. Shared by the server and the client, which compares it.
 */
export const STALE_ROW_MESSAGE = 'This row changed since you loaded it; reload';

/**
 * The code-point ranges an agent may not write into a payee, a memo or a reason: C0 control
 * characters (newline and tab included), DEL and the C1 controls, the line and paragraph
 * separators, and the bidirectional embeddings, overrides and isolates (U+202A–U+202E,
 * U+2066–U+2069), which can make a value read differently from what it is. The ordinary direction
 * marks U+200E and U+200F stay allowed: Hebrew text uses them. `mcp-servers/review/src/tools.ts`
 * holds a copy (rootDir boundary); keep the two in step.
 */
export const UNSAFE_AGENT_TEXT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];

/** True when `text` holds a character in {@link UNSAFE_AGENT_TEXT_RANGES}. */
export function hasUnsafeAgentText(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (UNSAFE_AGENT_TEXT_RANGES.some(([low, high]) => code >= low && code <= high)) return true;
  }
  return false;
}

/** The recorded half of an agent's field proposal that the ownership checks read. */
interface RecordedValue {
  value: string;
}

/** True while the row's payee is still exactly the one an agent proposed. */
export function agentOwnsPayee(row: {
  payeeName?: string | undefined;
  agentPayee?: RecordedValue | null | undefined;
}): boolean {
  return typeof row.agentPayee?.value === 'string' && row.agentPayee.value === row.payeeName;
}

/** True while the row's memo is still exactly the one an agent proposed. */
export function agentOwnsMemo(row: {
  memo?: string | null | undefined;
  agentMemo?: RecordedValue | null | undefined;
}): boolean {
  // `typeof … === 'string'`, not `?.value === row.memo`: a row read from an older file may lack
  // `memo`, and `undefined === undefined` would claim it for an agent that never wrote one.
  return typeof row.agentMemo?.value === 'string' && row.agentMemo.value === row.memo;
}

/** The shape {@link isTrustedSuggestion} and {@link agentOwnsAnyField} read. */
export interface AgentOwnershipInput {
  categoryId?: string | null;
  categorySuggestion?: { categoryId?: string; source?: string; confidence?: string } | null;
  payeeName?: string | undefined;
  agentPayee?: RecordedValue | null | undefined;
  memo?: string | null | undefined;
  agentMemo?: RecordedValue | null | undefined;
}

/** True while the row's category is still the one an agent proposed. */
export function agentOwnsCategory(row: AgentOwnershipInput): boolean {
  const suggestion = row.categorySuggestion;
  return (
    suggestion?.source === AGENT_SOURCE &&
    typeof row.categoryId === 'string' &&
    suggestion.categoryId === row.categoryId
  );
}

/** True while ANY of the row's payee, category or memo is still what an agent proposed. */
export function agentOwnsAnyField(row: AgentOwnershipInput): boolean {
  return agentOwnsCategory(row) || agentOwnsPayee(row) || agentOwnsMemo(row);
}

/**
 * THE rule for a suggestion trusted with no person looking: the row has a category, its
 * suggestion is `high` confidence, and no field of it is an agent's. "Approve auto-categorized"
 * requires it (plus `payee_history`, `isAutoApprovable` in matcher.ts), and a pending row without
 * it is in "Needs review" (`tabPredicate` in review-merge.ts). An agent's confidence is never
 * `high`, but its payee or memo can sit beside a `high` history category, which is why ownership
 * of every field counts, not only the category's.
 */
export function isTrustedSuggestion(row: AgentOwnershipInput): boolean {
  return (
    typeof row.categoryId === 'string' &&
    row.categorySuggestion?.confidence === 'high' &&
    !agentOwnsAnyField(row)
  );
}
