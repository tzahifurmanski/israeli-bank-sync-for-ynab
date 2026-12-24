import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { writeJsonAtomic } from './write-json-atomic.js';
import { logEvent } from './log-file.js';
import { PRODUCT_NAME } from './product.js';
import path from 'node:path';
import {
  findPayeeCategory,
  findMatchingPayee,
  normalizePayeeName,
  assignableCategoryIds,
  expectedTotalMilliunits,
  findSplitShape,
  isTransferPayeeName,
  nonBlank,
  providerKey,
  toMilliunits,
  transferPayeeLabel,
} from './matcher.js';
import { ignoreReason, type DecisionLookup } from './sync-decisions.js';
import { isIgnoredBankRow } from './match-criteria.js';
import { isUnassignableCategory, isLockedSplit, buildSplitSuggestion } from './splits.js';
import { lookupAlias } from './payee-aliases.js';
import {
  countWaitingRows,
  waitingCountsOf,
  waitingSession,
  type WaitingCounts,
} from './waiting-session.js';
import { categoryAllowedForAmount, type CategoryDirection } from './category-policy.js';
import {
  compileCategoryRules,
  findCategoryByName,
  resolveCategoryRule,
  type CategoryRules,
  type CompiledCategoryRules,
} from './category-rules.js';
import { isSessionDone, SESSION_SCHEMA_VERSION } from './types.js';
import type { DateWindow } from './sync-windows.js';
import type {
  IgnoredRow,
  IgnoreReason,
  ProviderTransaction,
  MatchResult,
  PayeeCategoryMapping,
  ResolvedRowDirective,
  SplitShape,
  SplitSuggestion,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from './types.js';

function getSessionsDir(sessionsDir?: string): string {
  return sessionsDir ?? path.join(process.cwd(), 'data', 'sessions');
}

/**
 * Identity-keyed directive lookup, throwing rather than silently defaulting on a miss.
 * Shared by two call sites that do the exact same "get a `ResolvedRowDirective` from a
 * `Map<ProviderTransaction, ResolvedRowDirective>` or throw" — `createSyncSession`'s
 * `lookupDirective` below (which additionally treats an ABSENT map as "every row is
 * regular", by delegating to this once it knows a map exists) and
 * `run-account-sync.ts`'s classify→match handoff (`directiveOf`, whose map is always
 * present — it seeds every fetched row itself, so a miss there can only mean row
 * object identity broke between classify and match).
 *
 * `context` is a short diagnostic tag identifying the call site (e.g. "new row",
 * "pending update", "classify→match") — folded into the message so a miss is
 * traceable to where it happened without needing two near-identical throw sites.
 */
export function requireDirective(
  map: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>,
  tx: ProviderTransaction,
  context: string
): ResolvedRowDirective {
  const found = map.get(tx);
  if (!found) {
    throw new Error(`directive lookup missed for ${providerKey(tx)} (${context})`);
  }
  return found;
}

/** The run a session comes from: its job, and its trace in the app's log (DECISIONS #173). */
export interface SessionOrigin {
  traceId?: string;
  jobId?: string;
}

export interface CreateSyncSessionParams {
  matchResult: MatchResult;
  provider: string;
  ynabAccountId: string;
  ynabAccountName: string;
  fetchDateRange: { start: string; end: string };
  categories: SyncSessionCategory[];
  payeeCategoryMap: Map<string, PayeeCategoryMapping>;
  existingPayees: string[];
  /** Learned payee aliases (normalized bank description → preferred payee name).
   *  Optional — defaults to an empty map, which leaves resolution unchanged. */
  payeeAliases?: Map<string, string>;
  /** Learned "how this payee is usually split" shapes, mined from YNAB history
   *  (`buildSplitShapeMap` in matcher.ts). Optional — omitting it defaults to an empty
   *  map and reproduces the no-split-shapes behavior exactly (same precedent as `payeeAliases`
   *  above), so a caller that has no history to mine stays valid. Used ONLY as the pre-fill
   *  source for an unassignable-category row's split suggestion — never as a trigger by itself
   *  (see `resolvePayeeAndCategory`'s post-step). */
  splitShapes?: Map<string, SplitShape>;
  /** Provider-rules directives (standalone PR2), keyed by ROW OBJECT IDENTITY — the same
   *  `ProviderTransaction` references `matchTransactions` was given (`run-account-sync.ts`
   *  builds ONE identity-keyed Map and threads it into both `matchTransactions` and here, so
   *  there is exactly one source of truth instead of two positionally-aligned arrays that could
   *  silently drift apart: a filter applied to one array but not its positional twin used
   *  to attach the wrong directive, or none, to a row with no error).
   *
   *  Absent → every row is treated as `regular` (today's default). When present, EVERY row in
   *  `matchResult.newTransactions` and every `matchResult.pendingMatches[].provider` MUST be a
   *  key in the map — a miss throws rather than silently defaulting to `regular` (a partial map
   *  is refused by design, not filled in). `skip` directives never reach here for a NEW row
   *  (`run-account-sync` partitions those out before matching), but a PENDING row CAN carry one
   *  (a skip-classified row can still be matched to an existing pending YNAB transaction by an
   *  unrelated tier); a pending match already exists in YNAB, so `skip` there is meaningless and
   *  is mapped to `{ kind: 'regular' }`, exactly as before. */
  directives?: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  /** Category-convention rules (standalone PR3): a provider-independent fallback
   *  that fills a `source: 'rule'` category suggestion for rows alias/history
   *  left uncategorized — matched against the RAW description AND the RESOLVED
   *  payee name, first match wins. Absent/empty → exactly the previous behavior. */
  categoryRules?: CategoryRules;
  skippedTransactions: Array<{ transaction: ProviderTransaction; reason: string }>;
  /** The decisions ledger's lookup, consulted for its IGNORES: a row the user Skipped in an
   *  earlier finished review is built as usual, then held in `ignoredRows` instead of being
   *  offered for review (Skip = Ignore, 2026-09-30). Absent → no row is ignored. */
  ignores?: DecisionLookup;
  /** Injected clock for the session id + `createdAt` timestamp. Optional — defaults to
   *  `new Date()`, i.e. exactly today's behavior for a caller that doesn't pass one.
   *  `run-account-sync.ts` threads its own injected `deps.now` here, so a scenario/test with a
   *  pinned clock gets a deterministic, controllable session id instead of an uncontrolled
   *  second `new Date()` call inside session creation. */
  now?: Date;
  /** The run this session comes from. Absent → the file names none. */
  origin?: SessionOrigin;
}

/**
 * Generate a unique session id from a timestamp, provider, and account name.
 *
 * Format: "2026-02-07T14-30-07_visaCal_7103" — SECONDS-granular, not minutes. Two syncs of the
 * same account inside the same minute (a re-sync, a retried job, two scenario steps close
 * together) used to produce the identical id, and the second write silently overwrote the
 * first session's file.
 *
 * The suffix is the last '-'-delimited segment of `ynabAccountName`, stripped to
 * `[a-zA-Z0-9_-]` (e.g. "VISA-7103" -> "7103"). A non-ASCII account name (e.g. a Hebrew
 * account name with no '-' segments at all, like "חשבון עו\"ש") strips to '' — that used to
 * collapse the id to a bare `{ts}_{provider}_` shared by EVERY account of that provider with a
 * non-ASCII name, colliding across genuinely different accounts. When the name-derived suffix
 * is empty, fall back to the first 8 characters of `ynabAccountId` with every non-alphanumeric
 * character stripped (not just hyphens — a plain UUID only ever has hyphens to strip, but the
 * code doesn't assume that) instead, so the id always carries an account-distinguishing suffix
 *.
 */
export function generateSessionId(
  provider: string,
  ynabAccountName: string,
  now: Date,
  ynabAccountId: string
): string {
  const ts = now.toISOString().slice(0, 19).replace(/:/g, '-');
  // Extract last part of account name (e.g., "VISA-7103" -> "7103", "Max" -> "Max")
  const nameParts = ynabAccountName.split('-');
  let suffix = (nameParts[nameParts.length - 1] ?? ynabAccountName)
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (!suffix) {
    suffix = ynabAccountId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  }
  return `${ts}_${provider}_${suffix}`;
}

/** How a directional history lookup reads in a suggestion's reason line. */
const DIRECTION_SUFFIX: Record<CategoryDirection, string> = {
  outflow: ' on expenses',
  inflow: ' on income',
  any: '',
};

/**
 * Alias/history payee+category resolution (steps 0–3 of `resolvePayeeAndCategory`, which wraps
 * this with the category-conventions fallback and then the unassignable-category split
 * post-step, in that order).
 * Tries in order:
 * 0. Learned payee alias (explicit user intent)
 * 1. Exact match in payeeCategoryMap (normalized key lookup)
 * 2. Substring match against existing YNAB payees, then category lookup
 * 3. Falls back to raw bank description
 *
 * Every history lookup passes `tx.amount`, so a payee's OUTFLOW history categorizes an expense
 * and its INFLOW history an income row — and a lookup whose only answer is income-only returns
 * nothing on an expense rather than pre-filling `Inflow: Ready to Assign` (see
 * `category-policy.ts`). Losing the category degrades a tier to exactly what an unknown payee
 * gets: the clean payee name, no suggestion, "needs a category" in review.
 *
 * A transfer label ("Transfer : <Account Name>") is never a real payee (see
 * `isTransferPayeeName`'s doc comment in matcher.ts) — sending one to YNAB as `payee_name`
 * fabricates a bogus external payee, and persisting one as a learned alias would corrupt every
 * future sync. Each of the three tiers below can emit one, by a DIFFERENT route: a learned
 * alias whose TARGET is the label (tier 0), a payee-history mapping whose `originalPayeeName`
 * is the label (tier 1), or `findMatchingPayee` returning the label via its own exact-match
 * early return (tier 2). Each tier therefore checks `isTransferPayeeName` on the value IT is
 * about to return and, on a hit, skips its ENTIRE branch — not just nulling the category — so
 * resolution falls through to the next tier, ending (at worst) at the raw-description fallback.
 * Never guessed, never partially applied.
 */
function resolveFromAliasAndHistory(
  tx: ProviderTransaction,
  payeeCategoryMap: Map<string, PayeeCategoryMapping>,
  existingPayees: string[],
  aliasLookup: Map<string, string>
): {
  payeeName: string;
  payeeAutoResolved: boolean;
  categorySuggestion: SyncSessionCandidate['categorySuggestion'];
  categoryId: string | null;
  categoryName: string | null;
} {
  const bankDescription = tx.description;

  // 0. Learned payee alias (explicit user intent) — highest priority, before history/substring.
  //    The payee NAME comes from the alias; the category is still derived from that payee's
  //    YNAB history (so a recategorization never goes stale).
  const aliasTarget = lookupAlias(bankDescription, aliasLookup);
  if (aliasTarget && !isTransferPayeeName(aliasTarget)) {
    const aliasMapping = findPayeeCategory(aliasTarget, payeeCategoryMap, tx.amount);
    return {
      payeeName: aliasTarget,
      payeeAutoResolved: true,
      categorySuggestion: aliasMapping
        ? {
            categoryId: aliasMapping.categoryId,
            categoryName: aliasMapping.categoryName,
            source: 'payee_history',
            confidence: 'high',
            reason: `Learned alias → "${aliasTarget}"`,
          }
        : null,
      categoryId: aliasMapping?.categoryId ?? null,
      categoryName: aliasMapping?.categoryName ?? null,
    };
  }

  // 1. Exact normalized match in payee-category map
  const mapping = findPayeeCategory(bankDescription, payeeCategoryMap, tx.amount);
  if (mapping && !isTransferPayeeName(mapping.originalPayeeName)) {
    const resolvedPayee = mapping.originalPayeeName;
    const payeeAutoResolved =
      normalizePayeeName(resolvedPayee) !== normalizePayeeName(bankDescription);
    return {
      payeeName: resolvedPayee,
      payeeAutoResolved,
      categorySuggestion: {
        categoryId: mapping.categoryId,
        categoryName: mapping.categoryName,
        source: 'payee_history',
        confidence: 'high',
        reason: `Previously used ${mapping.count} time(s) for "${mapping.originalPayeeName}"${DIRECTION_SUFFIX[mapping.direction]}`,
      },
      categoryId: mapping.categoryId,
      categoryName: mapping.categoryName,
    };
  }

  // 2. Substring match against existing YNAB payees
  const matchedPayee = findMatchingPayee(bankDescription, existingPayees);
  if (matchedPayee && !isTransferPayeeName(matchedPayee)) {
    // Found a matching payee name — look up its category too
    const payeeMapping = findPayeeCategory(matchedPayee, payeeCategoryMap, tx.amount);
    if (payeeMapping) {
      return {
        payeeName: matchedPayee,
        payeeAutoResolved: true,
        categorySuggestion: {
          categoryId: payeeMapping.categoryId,
          categoryName: payeeMapping.categoryName,
          source: 'payee_history',
          confidence: 'medium',
          reason: `Matched existing payee "${matchedPayee}" (substring)`,
        },
        categoryId: payeeMapping.categoryId,
        categoryName: payeeMapping.categoryName,
      };
    }
    // Payee matched but no category history — still use the clean name
    return {
      payeeName: matchedPayee,
      payeeAutoResolved: true,
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
    };
  }

  // 3. No match — use raw bank description
  return {
    payeeName: bankDescription,
    payeeAutoResolved: false,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
  };
}

/**
 * Auto-resolve payee and category for a provider transaction. Order:
 * alias → exact history → substring history → category-convention rule
 * (standalone PR3, ONLY when the category is still null) → unassignable-category split
 * post-step → raw fallback.
 *
 * The rule fallback never overrides an alias/history-derived category; it is
 * matched against BOTH the description THIS RESOLVER WAS GIVEN and the RESOLVED
 * payee name (post-alias/rename). On the ordinary path that description is the
 * raw bank description; on the payee-DIRECTIVE path `applyDirective` substitutes
 * the directive's payee for it before calling here, so the rule sees the
 * substituted payee (twice) and never the original generic bank description —
 * which is what a convention should match anyway. The rule's category name
 * resolves emoji/whitespace-tolerantly against the session snapshot —
 * unknown/ambiguous names produce no suggestion (never guess). Absent/empty
 * rules → exactly the pre-PR3 behavior.
 *
 * After the rule fallback, exactly ONE more post-step runs: the trigger is
 * **"the resolved category is unassignable"** (`isUnassignableCategory`) — NOT "this payee has
 * split history". In practice this is YNAB's "Split" pseudo-category id, which
 * `buildPayeeCategoryMap` happily learns from history like a real one. A rule hit above is
 * assignable by construction (`findCategoryByName` resolves against the real snapshot), so it
 * always wins outright over this post-step — the post-step only ever sees what alias/history
 * (or a misses/absent rule) left behind. `assignableIds.size === 0` makes the post-step a
 * complete no-op (same "unknown universe, don't blank everything out" doctrine as
 * `stripUnassignableCategories` in ynab-payloads.ts). When triggered: `categorySuggestion`/
 * `categoryId`/`categoryName` are cleared to `null` (a bogus id pre-filled onto a row is worse
 * than no suggestion at all), and `splitSuggestion` is populated from the payee's learned split
 * shape (`findSplitShape`) if one is known, else `null`. A cleared-with-no-shape row is strictly
 * better than a bogus pre-fill: it makes the row un-approvable until the user decides, rather
 * than silently wrong.
 */
function resolvePayeeAndCategory(
  tx: ProviderTransaction,
  payeeCategoryMap: Map<string, PayeeCategoryMapping>,
  existingPayees: string[],
  aliasLookup: Map<string, string>,
  categoryRules: CompiledCategoryRules | undefined,
  categories: SyncSessionCategory[],
  splitShapes: Map<string, SplitShape>,
  assignableIds: Set<string>,
  totalMilliunits: number
): {
  payeeName: string;
  payeeAutoResolved: boolean;
  categorySuggestion: SyncSessionCandidate['categorySuggestion'];
  categoryId: string | null;
  categoryName: string | null;
  splitSuggestion: SplitSuggestion | null;
} {
  const resolved = resolveFromAliasAndHistory(tx, payeeCategoryMap, existingPayees, aliasLookup);

  // Category-convention rule fallback (standalone PR3) — ONLY when alias/history left the
  // category null. A hit obeys the same sign policy as every other suggestion source: a rule
  // naming an income-only category must not pre-fill an expense (see category-policy.ts).
  let withRule = resolved;
  if (resolved.categoryId === null && categoryRules && categoryRules.length > 0) {
    const hit = resolveCategoryRule(tx.description, resolved.payeeName, categoryRules, categories);
    if (hit && categoryAllowedForAmount(hit.categoryName, tx.amount)) {
      withRule = {
        ...resolved,
        categorySuggestion: {
          categoryId: hit.categoryId,
          categoryName: hit.categoryName,
          source: 'rule',
          confidence: 'medium',
          reason: `Category rule: "${hit.rule.pattern}" → "${hit.rule.categoryName}"`,
        },
        categoryId: hit.categoryId,
        categoryName: hit.categoryName,
      };
    }
  }

  // Unassignable-category split post-step — runs on whatever alias/history/rule
  // resolution produced above.
  if (!isUnassignableCategory(withRule.categoryId, assignableIds)) {
    return { ...withRule, splitSuggestion: null };
  }

  const shape = findSplitShape(withRule.payeeName, splitShapes);
  return {
    payeeName: withRule.payeeName,
    payeeAutoResolved: withRule.payeeAutoResolved,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    splitSuggestion: shape ? buildSplitSuggestion(shape, totalMilliunits) : null,
  };
}

type ResolvedRowFields = ReturnType<typeof resolvePayeeAndCategory> & {
  memo: string | null;
  payeeSource?: 'rule';
  transferPayeeId?: string;
  transferAccountId?: string;
  transferAccountName?: string;
};

/**
 * Apply a provider-rules directive to one row BEFORE the normal alias/history
 * resolution (standalone PR2):
 * - `transfer` → PRE-MARK the row as an inter-account transfer. Review-first:
 *   the row stays `reviewStatus: 'pending'` like every other new row —
 *   `rowIsApprovable` accepts a transfer in place of a category, so it is
 *   approvable-but-unapproved, never auto-imported. Alias/history resolution is
 *   skipped (the counterparty is an account, not a payee); category stays null.
 * - `payee` → override the payee name, then run the NORMAL alias/history
 *   resolution on the overridden name (the alias store may map it further; the
 *   category derives from the new name's history).
 * - `category` → normal payee resolution, then the named category (emoji/
 *   whitespace-tolerant lookup) overrides the resolved category as a
 *   `source: 'rule'` suggestion. An unresolvable name falls through to the
 *   normal resolution — never guess an id.
 * - `regular` → normal resolution. `skip` should never reach here — a NEW row's `skip` is
 *   partitioned out by `run-account-sync` before matching, and a PENDING row's `skip` is
 *   downgraded to `regular` by `createSyncSession` itself before calling here (see
 *   `CreateSyncSessionParams.directives`'s doc comment) — but is treated as regular
 *   defensively regardless.
 * A directive `memo` (e.g. the extracted `עבור:` purpose) overrides the provider memo.
 * Pending rows get the same semantics (the update path writes payee_name/memo;
 * a pending transfer uses the same row fields the review UI sets).
 *
 * `splitShapes`/`assignableIds`/`totalMilliunits` thread through to
 * `resolvePayeeAndCategory`'s unassignable-category post-step (see its doc comment). Two
 * branches interact with that post-step explicitly:
 * - `transfer` never carries a category OR a split — `splitSuggestion` is always `null`.
 * - `category` resolves a RULE-named category via `findCategoryByName` against the real
 *   snapshot, so it is assignable by construction; an explicit rule therefore OVERRIDES any
 *   split suggestion the post-step may have produced (order: resolve → post-step → rule
 *   override).
 */
function applyDirective(
  tx: ProviderTransaction,
  directive: ResolvedRowDirective | undefined,
  payeeCategoryMap: Map<string, PayeeCategoryMapping>,
  existingPayees: string[],
  aliasLookup: Map<string, string>,
  categories: SyncSessionCategory[],
  categoryRules: CompiledCategoryRules | undefined,
  splitShapes: Map<string, SplitShape>,
  assignableIds: Set<string>,
  totalMilliunits: number
): ResolvedRowFields {
  const baseMemo = tx.memo ?? null;
  const resolve = (t: ProviderTransaction): ReturnType<typeof resolvePayeeAndCategory> =>
    resolvePayeeAndCategory(
      t,
      payeeCategoryMap,
      existingPayees,
      aliasLookup,
      categoryRules,
      categories,
      splitShapes,
      assignableIds,
      totalMilliunits
    );

  if (directive?.kind === 'transfer') {
    return {
      // The YNAB-style transfer label — the same producer the manual account pick uses, so
      // rule-marked and hand-marked transfer rows read the same and review shows the payee
      // YNAB will show. Safety invariants (never a real payee, never an alias, healed on
      // exit from transfer mode): see transferPayeeLabel/isTransferPayeeName in matcher.ts.
      payeeName: transferPayeeLabel(directive.transferAccountName),
      payeeAutoResolved: false,
      categorySuggestion: null,
      categoryId: null, // transfers take no category ("Category not needed")
      categoryName: null,
      splitSuggestion: null, // transfers take no split either
      memo: baseMemo,
      transferPayeeId: directive.transferPayeeId,
      transferAccountId: directive.transferAccountId,
      transferAccountName: directive.transferAccountName,
    };
  }

  if (directive?.kind === 'payee') {
    const resolved = resolve({ ...tx, description: directive.payee });
    return {
      ...resolved,
      // The rule already replaced the raw bank description with the real payee.
      payeeAutoResolved: resolved.payeeAutoResolved || directive.payee !== tx.description,
      // Provenance marker: the ORIGINAL description is generic (that's why a rule
      // rewrote it) — the import route must NOT learn description→payee as a
      // alias, or other rows sharing the generic description get mislabeled.
      payeeSource: 'rule',
      memo: directive.memo ?? baseMemo,
    };
  }

  if (directive?.kind === 'category') {
    const resolved = resolve(tx);
    const match = findCategoryByName(directive.categoryName, categories);
    // Fall through — never guess — when the name is unknown/ambiguous, and equally when the
    // rule names a category this transaction's sign forbids (an income-only category on an
    // expense). A misconfigured rule must not do what sign-blind history used to.
    if (!match || !categoryAllowedForAmount(match.name, tx.amount)) {
      return { ...resolved, memo: directive.memo ?? baseMemo };
    }
    return {
      ...resolved,
      categorySuggestion: {
        categoryId: match.id,
        categoryName: match.name,
        source: 'rule',
        confidence: 'medium',
        reason: `Provider rule: category "${directive.categoryName}"`,
      },
      categoryId: match.id,
      categoryName: match.name,
      splitSuggestion: null, // an explicit rule category overrides any split suggestion
      memo: directive.memo ?? baseMemo,
    };
  }

  // regular / absent — and `skip` defensively (partitioned out upstream).
  const resolved = resolve(tx);
  const memoOverride = directive?.kind === 'regular' ? directive.memo : undefined;
  return { ...resolved, memo: memoOverride ?? baseMemo };
}

/**
 * Bring a pending row written before 2026-09-27 (no `bankMemo`) in line with today's memo
 * default, once, on read. Such a row's memo started from the BANK side (a rule-extracted memo,
 * else `provider.memo`) — left as is, the import would write that bank text over the owner's YNAB
 * memo, or wipe it via `memo: null` when the bank had none. So it gets today's default in full:
 * the legacy memo (else `provider.memo`) becomes `bankMemo`, and `memo` becomes the YNAB memo
 * when there is one. A legacy memo the user had EDITED is therefore not lost — it is the
 * one-click "bank" hint in review. Imported rows are history and are left untouched. Mutates in
 * place; returns rows healed.
 */
export function healLegacyPendingMemos(session: SyncSession): number {
  let healed = 0;
  for (const row of session.pendingUpdates) {
    if (row.bankMemo !== undefined || row.reviewStatus === 'imported') continue;
    row.bankMemo = nonBlank(row.memo) ?? nonBlank(row.provider.memo);
    row.memo = nonBlank(row.ynabTransaction.memo) ?? row.bankMemo;
    healed++;
  }
  return healed;
}

/**
 * Package a MatchResult and metadata into a SyncSession for the web GUI.
 */
export function createSyncSession(params: CreateSyncSessionParams): SyncSession {
  const {
    matchResult,
    provider,
    ynabAccountId,
    ynabAccountName,
    fetchDateRange,
    categories,
    payeeCategoryMap,
    existingPayees,
    payeeAliases,
    splitShapes: splitShapesParam,
    directives,
    categoryRules,
    skippedTransactions,
    ignores,
    now,
    origin,
  } = params;

  /**
   * Identity-keyed directive lookup. Absent map → every row is `regular` (undefined,
   * handled by `applyDirective` the same way it always has). A present map that is missing an
   * entry for `tx` is a bug in the caller (a filter applied to one side but not the other) —
   * delegates the throw-on-miss half to `requireDirective` above once it knows a map exists.
   */
  function lookupDirective(
    tx: ProviderTransaction,
    context: string
  ): ResolvedRowDirective | undefined {
    if (!directives) return undefined;
    return requireDirective(directives, tx, context);
  }

  const aliasLookup = payeeAliases ?? new Map<string, string>();
  // Compile the convention rules ONCE per session (the CLI already validated them
  // at load) — per-row matching is then pure regex tests, never compilation.
  const compiledCategoryRules = categoryRules ? compileCategoryRules(categoryRules) : undefined;
  const splitShapes = splitShapesParam ?? new Map<string, SplitShape>();
  // Computed ONCE per session, from the category snapshot the session itself carries — every
  // row's resolution (new + pending) consults the SAME set, never recomputed per-row.
  const assignableIds = assignableCategoryIds(categories);

  // One clock for the whole session — the id's timestamp and `createdAt` are the same instant,
  // and both come from the caller's injected clock when one is provided.
  const clock = now ?? new Date();
  const id = generateSessionId(provider, ynabAccountName, clock, ynabAccountId);
  const createdAt = clock.toISOString();

  const builtNew: SyncSessionCandidate[] = matchResult.newTransactions.map((tx, index) => {
    const totalMilliunits = expectedTotalMilliunits({ provider: tx });
    const fields = applyDirective(
      tx,
      lookupDirective(tx, 'new row'),
      payeeCategoryMap,
      existingPayees,
      aliasLookup,
      categories,
      compiledCategoryRules,
      splitShapes,
      assignableIds,
      totalMilliunits
    );
    return {
      rowId: `new-${index + 1}`,
      provider: tx,
      ...fields,
      reviewStatus: 'pending' as const,
    };
  });

  const builtPending: SyncSessionPendingUpdate[] = matchResult.pendingMatches.map(
    (match, index) => {
      // A pending row's split TARGET total is the EXISTING YNAB amount, not the bank amount —
      // `expectedTotalMilliunits` already encodes exactly that rule (see its doc comment).
      const totalMilliunits = expectedTotalMilliunits({
        provider: match.provider,
        ynabTransaction: match.ynab,
      });
      // A `skip` directive is meaningless on a pending row — it already exists in YNAB — so it
      // degrades to `regular`, matching the semantics `run-account-sync` used to apply itself
      // before this Map-based lookup replaced its old positionally-aligned directive arrays.
      const rawDirective = lookupDirective(match.provider, 'pending update');
      const directive = rawDirective?.kind === 'skip' ? { kind: 'regular' as const } : rawDirective;
      const fields = applyDirective(
        match.provider,
        directive,
        payeeCategoryMap,
        existingPayees,
        aliasLookup,
        categories,
        compiledCategoryRules,
        splitShapes,
        assignableIds,
        totalMilliunits
      );
      // `categoryLocked`: the EXISTING YNAB transaction is itself an already-split (or
      // otherwise unassignable-category) row — its categorization must never be touched by this
      // update. The payee half of `fields` (a learned rename is still valuable) is kept; the
      // category/split half is forcibly cleared REGARDLESS of what `fields` resolved, since we
      // cannot act on a category we cannot touch. This is LOAD-BEARING (see `rowIsApprovable`'s
      // doc comment in matcher.ts): without `categoryLocked`, clearing the bogus pre-fill would
      // leave every already-split row permanently un-approvable — the exact "review that can't
      // be finished" bug this same change fixes. Conditional spread (not `categoryLocked:
      // false`) because `exactOptionalPropertyTypes` is on — the key must be ABSENT, not
      // present-with-false, for a normal row.
      const locked = isLockedSplit(match.ynab, assignableIds);
      const lockedOverride = locked
        ? {
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
            splitSuggestion: null,
            categoryLocked: true as const,
          }
        : {};
      // The memo starts from what YNAB already has — the owner may have written a better note
      // on the scheduled/manual row than the bank's text, and the import writes the row's memo
      // back. The bank-side memo (rule-extracted or raw) is kept as `bankMemo` for review.
      return {
        rowId: `upd-${index + 1}`,
        provider: match.provider,
        ynabTransaction: match.ynab,
        ...fields,
        ...lockedOverride,
        memo: nonBlank(match.ynab.memo) ?? fields.memo,
        bankMemo: fields.memo,
        reviewStatus: 'pending' as const,
      };
    }
  );

  // Rows the user Skipped in an earlier finished review are held out of review — AFTER they are
  // built, with their rowIds, so Un-ignore only has to move one back. Partitioned here rather than
  // in the matcher on purpose: an ignored row is still new/pending, never "matched", and it must
  // stay visible (the "Ignored" group) rather than disappear.
  // An ignore recorded with a reason (a YNAB duplicate import id) carries it onto the row,
  // so review can say why the row is there.
  const ignoredRows: IgnoredRow[] = [];
  const reasonOf = (
    tx: ProviderTransaction,
    ynabTransactionId?: string
  ): { reason?: IgnoreReason } => {
    const reason =
      ignores &&
      ignoreReason(
        ignores,
        ynabAccountId,
        providerKey(tx),
        toMilliunits(tx.amount),
        ynabTransactionId
      );
    return reason ? { reason } : {};
  };
  const newTransactions = builtNew.filter((row) => {
    if (!isIgnoredBankRow(ignores, ynabAccountId, row.provider)) return true;
    ignoredRows.push({ side: 'new', row, ...reasonOf(row.provider) });
    return false;
  });
  const pendingUpdates = builtPending.filter((row) => {
    if (!isIgnoredBankRow(ignores, ynabAccountId, row.provider, row.ynabTransaction.id)) {
      return true;
    }
    ignoredRows.push({
      side: 'pending',
      row,
      ...reasonOf(row.provider, row.ynabTransaction.id),
    });
    return false;
  });

  // Convert payeeCategoryMap from Map to Array for JSON serialization
  const payeeCategoryArray = Array.from(payeeCategoryMap.values());
  const splitShapesArray = Array.from(splitShapes.values());

  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    id,
    createdAt,
    provider,
    ynabAccountId,
    ynabAccountName,
    fetchDateRange,
    stats: {
      totalFetched: matchResult.stats.total,
      matched: matchResult.stats.matched,
      pendingMatches: pendingUpdates.length,
      new: newTransactions.length,
      skipped: skippedTransactions.length,
      // Only when there are some — a session with none is byte-identical to before ignores.
      ...(ignoredRows.length > 0 ? { ignored: ignoredRows.length } : {}),
    },
    newTransactions,
    pendingUpdates,
    skippedTransactions,
    ...(ignoredRows.length > 0 ? { ignoredRows } : {}),
    categories,
    payeeCategoryMap: payeeCategoryArray,
    existingPayees,
    status: 'pending_review',
    splitShapes: splitShapesArray,
    ...(origin?.traceId !== undefined ? { traceId: origin.traceId } : {}),
    ...(origin?.jobId !== undefined ? { jobId: origin.jobId } : {}),
    ...(matchResult.matchedBy?.length ? { matchedBy: matchResult.matchedBy } : {}),
  };
}

export { SESSION_SCHEMA_VERSION };

/**
 * A session file this build must not use: written by a NEWER version of the app (`kind:
 * 'newer'`), or carrying a `schemaVersion` that is no version at all (`'invalid'`). Thrown by
 * `loadSyncSession` before anything else reads the file, so the file is never healed, mutated or
 * written back: the web store turns it into a 409 with a fixed text, and a listing skips it.
 */
export class SessionSchemaError extends Error {
  constructor(
    readonly kind: 'newer' | 'invalid',
    message: string
  ) {
    super(message);
    this.name = 'SessionSchemaError';
  }
}

/**
 * Why a parsed session file cannot be used by this build, or null when it can. No
 * `schemaVersion` is version 1 (every file written before versions existed). A version from 1 up
 * to `SESSION_SCHEMA_VERSION` is usable (a later bump migrates the older ones in
 * `loadSyncSession`); a higher one is a newer app's file; anything else is not a version.
 */
export function sessionSchemaProblem(
  parsed: unknown
): { kind: 'newer' | 'invalid'; reason: string } | null {
  if (!parsed || typeof parsed !== 'object' || !('schemaVersion' in parsed)) return null;
  const version: unknown = parsed.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    // Never echo the value: it comes from the file and goes to a terminal and a log.
    return { kind: 'invalid', reason: `its schemaVersion is not a version (${typeof version})` };
  }
  if (version > SESSION_SCHEMA_VERSION) {
    return {
      kind: 'newer',
      reason:
        `it was written by a newer version of ${PRODUCT_NAME} (session schema ${version}; this ` +
        `version reads up to ${SESSION_SCHEMA_VERSION})`,
    };
  }
  return null;
}

/**
 * Write a SyncSession to disk as JSON, stamped with the current schema version (first, so a
 * person reading the file sees it). Creates the data/sessions/ directory if it doesn't exist.
 * Returns the absolute file path.
 */
export async function writeSyncSession(
  session: SyncSession,
  sessionsDir?: string
): Promise<string> {
  const filePath = path.join(getSessionsDir(sessionsDir), `${session.id}.json`);
  const { schemaVersion: _loaded, ...rest } = session;
  // Atomic: the review page's GET can overlap a row PATCH's write (see write-json-atomic.ts).
  await writeJsonAtomic(filePath, { schemaVersion: SESSION_SCHEMA_VERSION, ...rest });
  return filePath;
}

/**
 * Load a SyncSession from disk by its ID. Throws if the file does not exist, and throws
 * `SessionSchemaError` for a file this build must not use (see `sessionSchemaProblem`), leaving
 * it untouched. A file with no version is version 1, today's shape, and loads as before.
 */
export async function loadSyncSession(id: string, sessionsDir?: string): Promise<SyncSession> {
  const dir = getSessionsDir(sessionsDir);
  const filePath = path.join(dir, `${id}.json`);
  const content = await readFile(filePath, 'utf-8');
  const parsed: unknown = JSON.parse(content);
  const problem = sessionSchemaProblem(parsed);
  if (problem) {
    throw new SessionSchemaError(
      problem.kind,
      `Session ${id} cannot be opened: ${problem.reason}. The file was left as it is.`
    );
  }
  return parsed as SyncSession;
}

/**
 * Delete a session's file and its sidecars: the temp files an atomic write leaves beside it when
 * the process dies between write and rename (`<id>.json.<uuid>.tmp`). Sidecars go first and the
 * session file last, so a removal cut short leaves a session that is still listed (and removed
 * next time), never an orphan nothing would find. Returns the names removed, in that order.
 *
 * The caller holds the session's lock and has validated `id` (`web/src/lib/session-store.ts`,
 * the only caller): this function decides nothing.
 */
export async function removeSyncSessionFiles(id: string, sessionsDir?: string): Promise<string[]> {
  const dir = getSessionsDir(sessionsDir);
  const main = `${id}.json`;
  const names = await readdir(dir);
  const sidecars = names.filter((n) => n.startsWith(`${main}.`) && n.endsWith('.tmp')).sort();
  const order = [...sidecars, ...(names.includes(main) ? [main] : [])];
  for (const name of order) await rm(path.join(dir, name), { force: true });
  return order;
}

/**
 * Merge a prior waiting session's rows into a newly created retry session so
 * retrying missing windows never hides the rows that the partial sync kept.
 * Assigns fresh unique `rowId`s across new, pending, and ignored rows. Pure.
 */
export function mergePriorSession(prior: SyncSession, next: SyncSession): SyncSession {
  const idKey = (tx: ProviderTransaction): string | null =>
    tx.identifier ? `${tx.date}|${tx.amount}|${tx.identifier}` : null;
  const seenNewKeys = new Set(
    prior.newTransactions.map((r) => idKey(r.provider)).filter((k): k is string => k !== null)
  );
  const extraNew = next.newTransactions.filter((r) => {
    const k = idKey(r.provider);
    return k === null || !seenNewKeys.has(k);
  });
  let newSeq = 0;
  let updSeq = 0;
  const nextNewId = (): string => `new-${++newSeq}`;
  const nextUpdId = (): string => `upd-${++updSeq}`;

  const newTransactions = [...prior.newTransactions, ...extraNew].map((r) => ({
    ...r,
    rowId: nextNewId(),
  }));

  const seenPendingIds = new Set(prior.pendingUpdates.map((p) => p.ynabTransaction.id));
  const extraPending = next.pendingUpdates.filter((p) => !seenPendingIds.has(p.ynabTransaction.id));
  const pendingUpdates = [...prior.pendingUpdates, ...extraPending].map((p) => ({
    ...p,
    rowId: nextUpdId(),
  }));

  const priorIgnored = prior.ignoredRows ?? [];
  const nextIgnored = next.ignoredRows ?? [];
  const seenIgnoredNewKeys = new Set(
    priorIgnored
      .filter((r): r is Extract<IgnoredRow, { side: 'new' }> => r.side === 'new')
      .map((r) => idKey(r.row.provider))
      .filter((k): k is string => k !== null)
  );
  const seenIgnoredPendingIds = new Set(
    priorIgnored
      .filter((r): r is Extract<IgnoredRow, { side: 'pending' }> => r.side === 'pending')
      .map((r) => r.row.ynabTransaction.id)
  );
  const extraIgnored = nextIgnored.filter((r) => {
    if (r.side === 'pending') return !seenIgnoredPendingIds.has(r.row.ynabTransaction.id);
    const k = idKey(r.row.provider);
    return k === null || !seenIgnoredNewKeys.has(k);
  });
  const ignoredRows: IgnoredRow[] = [...priorIgnored, ...extraIgnored].map((r) =>
    r.side === 'new'
      ? { ...r, row: { ...r.row, rowId: nextNewId() } }
      : { ...r, row: { ...r.row, rowId: nextUpdId() } }
  );

  const seenSkippedKeys = new Set(
    prior.skippedTransactions
      .map((s) => idKey(s.transaction))
      .filter((k): k is string => k !== null)
  );
  const extraSkipped = next.skippedTransactions.filter((s) => {
    const k = idKey(s.transaction);
    return k === null || !seenSkippedKeys.has(k);
  });
  const skippedTransactions = [...prior.skippedTransactions, ...extraSkipped];

  const matchedBy =
    prior.matchedBy?.length || next.matchedBy?.length
      ? [...(prior.matchedBy ?? []), ...(next.matchedBy ?? [])]
      : undefined;

  const dedupedPending = next.pendingUpdates.length - extraPending.length;
  const stats: SyncSession['stats'] = {
    totalFetched: prior.stats.totalFetched + next.stats.totalFetched,
    matched: prior.stats.matched + next.stats.matched,
    pendingMatches: prior.stats.pendingMatches + next.stats.pendingMatches - dedupedPending,
    new: newTransactions.length,
    skipped: skippedTransactions.length,
    ...(prior.stats.ignored !== undefined || next.stats.ignored !== undefined
      ? { ignored: ignoredRows.length }
      : {}),
  };

  return {
    ...next,
    fetchDateRange: {
      start:
        prior.fetchDateRange.start < next.fetchDateRange.start
          ? prior.fetchDateRange.start
          : next.fetchDateRange.start,
      end:
        prior.fetchDateRange.end > next.fetchDateRange.end
          ? prior.fetchDateRange.end
          : next.fetchDateRange.end,
    },
    stats,
    newTransactions,
    pendingUpdates,
    skippedTransactions,
    ...(ignoredRows.length > 0 ? { ignoredRows } : {}),
    ...(matchedBy ? { matchedBy } : {}),
  };
}

/** Stable bank-row identity key for carrying review edits across re-matching. */
function bankRowIdentityKey(tx: ProviderTransaction): string {
  return tx.identifier
    ? `id:${tx.date}|${tx.amount}|${tx.identifier}`
    : `fb:${tx.date}|${tx.amount}|${tx.description}`;
}

/** Extract every bank transaction held in a session (for one-pass re-matching on retry). */
export function extractSessionBankRows(session: SyncSession): ProviderTransaction[] {
  return [
    ...session.newTransactions.map((r) => r.provider),
    ...session.pendingUpdates.map((p) => p.provider),
    ...session.skippedTransactions.map((s) => s.transaction),
    ...(session.ignoredRows ?? []).map((r) => r.row.provider),
    ...(session.partialSync?.matchedTransactions ?? []),
  ];
}

/**
 * Carry user review edits from `prior` onto `next` by bank-row identity (and YNAB transaction id
 * for pending updates), while keeping `next`'s fresh unique `rowId`s. Pure.
 */
export function preserveReviewEdits(prior: SyncSession, next: SyncSession): SyncSession {
  const priorNewByKey = new Map<string, SyncSessionCandidate[]>();
  for (const row of prior.newTransactions) {
    const k = bankRowIdentityKey(row.provider);
    const list = priorNewByKey.get(k);
    if (list) list.push(row);
    else priorNewByKey.set(k, [row]);
  }
  const newTransactions = next.newTransactions.map((row) => {
    const prev = priorNewByKey.get(bankRowIdentityKey(row.provider))?.shift();
    if (!prev) return row;
    return {
      ...prev,
      rowId: row.rowId,
      provider: row.provider,
    };
  });

  const priorPendingByYnabId = new Map(
    prior.pendingUpdates.map((p) => [p.ynabTransaction.id, p] as const)
  );
  const pendingUpdates = next.pendingUpdates.map((row) => {
    const prev = priorPendingByYnabId.get(row.ynabTransaction.id);
    if (!prev || bankRowIdentityKey(prev.provider) !== bankRowIdentityKey(row.provider)) {
      return row;
    }
    return {
      ...prev,
      rowId: row.rowId,
      provider: row.provider,
      ynabTransaction: row.ynabTransaction,
    };
  });

  return { ...next, newTransactions, pendingUpdates };
}

export type PriorSessionResult =
  | { status: 'ok'; session: SyncSession }
  | { status: 'superseded'; reason: string }
  | { status: 'none' };

function sameSortedWindows(a: readonly DateWindow[], b: readonly DateWindow[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x.start.localeCompare(y.start));
  const sb = [...b].sort((x, y) => x.start.localeCompare(y.start));
  return sa.every((w, i) => w.start === sb[i]?.start && w.end === sb[i]?.end);
}

/**
 * Load and verify the partial session a retry intends to merge with. When `priorSessionId` is
 * given, verifies it exists, belongs to `accountId`, is still waiting, has not been superseded
 * by a newer waiting session, and matches `expectedMissingWindows`.
 */
export async function loadPriorSyncSession(
  accountId: string,
  priorSessionId: string | undefined,
  expectedMissingWindows: readonly DateWindow[] | undefined,
  sessionsDir?: string
): Promise<PriorSessionResult> {
  if (!priorSessionId) {
    const waiting = await loadWaitingSyncSession(accountId, sessionsDir);
    return waiting ? { status: 'ok', session: waiting } : { status: 'none' };
  }
  const summaries = await listSyncSessions(sessionsDir);
  const latestWaiting = waitingSession(summaries, { id: accountId });
  let prior: SyncSession;
  try {
    prior = await loadSyncSession(priorSessionId, sessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'superseded', reason: 'The partial sync session no longer exists.' };
    }
    throw err;
  }
  if (prior.ynabAccountId !== accountId) {
    return { status: 'superseded', reason: 'The partial sync session belongs to another account.' };
  }
  if (isSessionDone(prior.status)) {
    return { status: 'superseded', reason: 'The partial sync session was already finished.' };
  }
  if (latestWaiting && latestWaiting.id !== prior.id) {
    return {
      status: 'superseded',
      reason: 'A newer sync session superseded the partial sync.',
    };
  }
  if (
    prior.partialSync?.missingWindows &&
    expectedMissingWindows &&
    !sameSortedWindows(prior.partialSync.missingWindows, expectedMissingWindows)
  ) {
    return {
      status: 'superseded',
      reason: 'The partial sync session has different missing dates.',
    };
  }
  return { status: 'ok', session: prior };
}

/**
 * Load the latest waiting (not done) session for `accountId`, or null if none exists.
 */
export async function loadWaitingSyncSession(
  accountId: string,
  sessionsDir?: string
): Promise<SyncSession | null> {
  const summaries = await listSyncSessions(sessionsDir);
  const found = waitingSession(summaries, { id: accountId });
  if (!found) return null;
  try {
    return await loadSyncSession(found.id, sessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Summary info for a session listing (avoids loading full transaction data).
 */
export interface SyncSessionSummary {
  id: string;
  createdAt: string;
  provider: string;
  /** Stable YNAB account UUID — the dashboard's join key. */
  ynabAccountId: string;
  ynabAccountName: string;
  status: SyncSession['status'];
  stats: SyncSession['stats'];
  /**
   * Rows not yet imported RIGHT NOW (see `countWaitingRows`), counted from the session file.
   * `stats` is frozen at sync time and never updated, so it overstates a partially imported
   * session; the dashboard and sync plan read this instead.
   */
  waiting: WaitingCounts;
}

/**
 * Live waiting counts from a parsed session file. `isSummaryShaped` checks `stats` but not the
 * row arrays, so a hand-edited file without them falls back to its sync-time stats.
 */
function summarizeWaiting(session: SyncSession): WaitingCounts {
  if (!Array.isArray(session.newTransactions) || !Array.isArray(session.pendingUpdates)) {
    return waitingCountsOf({ stats: session.stats });
  }
  return countWaitingRows(session);
}

/**
 * The fields a summary needs; anything less is a file we refuse to summarize. Checks the
 * specific `stats` counts that downstream consumers dereference unguarded (`dashboard-view.ts`'s
 * `stats.new + stats.pendingMatches`, `sync-plan.ts`'s `totalFetched`/`matched`/`new`/
 * `pendingMatches`, `session-card-view.ts`'s `new`/`pendingMatches`) — a bare `!!s.stats` let
 * `stats: {}` through and turned into "NaN to review" on the dashboard.
 */
function isSummaryShaped(value: unknown): value is SyncSession {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<SyncSession>;
  return (
    typeof s.id === 'string' &&
    typeof s.createdAt === 'string' &&
    typeof s.status === 'string' &&
    !!s.stats &&
    typeof s.stats === 'object' &&
    typeof s.stats.totalFetched === 'number' &&
    typeof s.stats.matched === 'number' &&
    typeof s.stats.new === 'number' &&
    typeof s.stats.pendingMatches === 'number'
  );
}

/**
 * List all available sync sessions, sorted by createdAt descending.
 * Returns summary info only (not full transaction data).
 * Returns an empty array if the sessions directory doesn't exist, and throws if it cannot be read.
 * An unreadable or malformed file (a hand-edited or pre-atomic-write legacy file, or a stray
 * non-session .json), or one from a newer version of the app, is skipped with a logged line
 * rather than throwing — a listing is used by the dashboard, /sessions and /review, so one bad
 * file must not brick all of them.
 */
export async function listSyncSessions(sessionsDir?: string): Promise<SyncSessionSummary[]> {
  const { entries } = await readSessionDirectory(sessionsDir);
  const summaries = entries.map((entry) => entry.summary);
  summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return summaries;
}

/** One session file as the directory holds it (for the retention rule, DECISIONS #125). */
export interface SessionFileEntry {
  /** The id the FILE NAME gives (`<fileId>.json`). Retention trusts this, not the content. */
  fileId: string;
  summary: SyncSessionSummary;
  /** The session's own record of when it finished, when it has one. */
  finishedAt?: string;
  /** The file's modification time, read before its content. */
  mtimeMs: number;
}

/**
 * Each `.json` file's identity and state, keyed by name: inode, size and modification time. Two
 * equal signatures mean no session file was added, removed or rewritten in between (a rewrite is
 * an atomic rename, so it always brings a new inode).
 */
export type SessionDirectorySignature = Map<string, string>;

export interface SessionDirectory {
  entries: SessionFileEntry[];
  signature: SessionDirectorySignature;
  /**
   * The files that are there but could not be used as a session (each one logged). A listing
   * leaves them out; a caller that must know that NO session waits has to refuse on them.
   */
  skipped: string[];
}

async function statStamp(filePath: string): Promise<{ stamp: string; mtimeMs: number } | null> {
  try {
    const st = await stat(filePath);
    return { stamp: `${st.ino}:${st.size}:${st.mtimeMs}`, mtimeMs: st.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The directory's file names; none when it does not exist. Any other failure is thrown: taken for
 * an empty folder, it would say that no session waits, which the reconcile gate would believe.
 */
async function sessionFileNames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((file) => file.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The directory's signature alone: a `readdir` and a `stat` per file, no reads. */
export async function sessionDirectorySignature(
  sessionsDir?: string
): Promise<SessionDirectorySignature> {
  const dir = getSessionsDir(sessionsDir);
  const signature: SessionDirectorySignature = new Map();
  for (const file of await sessionFileNames(dir)) {
    const st = await statStamp(path.join(dir, file));
    if (st) signature.set(file, st.stamp);
  }
  return signature;
}

/**
 * Read every session file once: what `listSyncSessions` shows, plus each file's name, its
 * finish time and modification time, and the directory's signature (each file stat'ed BEFORE it
 * is read, so a file rewritten in between shows up as changed next time). A file that cannot be
 * read, is not shaped like a session, or comes from a newer version is skipped with one logged
 * line, and stays in the signature.
 */
export async function readSessionDirectory(sessionsDir?: string): Promise<SessionDirectory> {
  const dir = getSessionsDir(sessionsDir);
  const signature: SessionDirectorySignature = new Map();
  const entries: SessionFileEntry[] = [];
  const skipped: string[] = [];

  for (const file of await sessionFileNames(dir)) {
    const filePath = path.join(dir, file);
    const sessionId = file.slice(0, -'.json'.length);
    let parsed: unknown;
    let st: { stamp: string; mtimeMs: number } | null;
    try {
      st = await statStamp(filePath);
      if (!st) continue; // removed between the listing and the stat
      signature.set(file, st.stamp);
      parsed = JSON.parse(await readFile(filePath, 'utf-8'));
    } catch (error) {
      // Removed between the listing and the read (the retention rule): not a problem.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      skipped.push(file);
      logEvent('session.file_skipped', {
        msg: `[sessions] skipping unreadable session file ${file}`,
        error,
        code: 'SESSION_FILE_SKIPPED',
        sessionId,
        attrs: { problem: 'unreadable' },
      });
      continue;
    }
    const problem = sessionSchemaProblem(parsed);
    if (problem) {
      skipped.push(file);
      logEvent('session.file_skipped', {
        msg: `[sessions] skipping session file ${file}: ${problem.reason}. The file was left as it is.`,
        code: 'SESSION_FILE_SKIPPED',
        sessionId,
        attrs: { problem: 'schemaVersion' },
      });
      continue;
    }
    if (!isSummaryShaped(parsed)) {
      skipped.push(file);
      logEvent('session.file_skipped', {
        msg: `[sessions] skipping malformed session file ${file}`,
        code: 'SESSION_FILE_SKIPPED',
        sessionId,
        attrs: { problem: 'malformed' },
      });
      continue;
    }
    const session = parsed;
    entries.push({
      fileId: sessionId,
      summary: {
        id: session.id,
        createdAt: session.createdAt,
        provider: session.provider,
        ynabAccountId: session.ynabAccountId,
        ynabAccountName: session.ynabAccountName,
        status: session.status,
        stats: session.stats,
        waiting: summarizeWaiting(session),
      },
      ...(typeof session.finishedAt === 'string' ? { finishedAt: session.finishedAt } : {}),
      mtimeMs: st.mtimeMs,
    });
  }
  return { entries, signature, skipped };
}
