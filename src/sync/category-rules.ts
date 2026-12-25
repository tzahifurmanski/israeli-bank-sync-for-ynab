/**
 * Config-driven category-conventions engine (standalone PR3).
 *
 * A provider-INDEPENDENT fallback that fills a category suggestion for review
 * rows that alias/history resolution left uncategorized: merchant conventions
 * like "רולדין → Going out/Dining Out" or "סונול → 🚗 Fuel", driven by the gitignored
 * `config/category-rules.json` (an ORDERED list; the committed
 * `config/category-rules.example.json` is a template and is never read).
 *
 * ORDER MATTERS: first match wins, and the first match is TERMINAL — if its
 * category name doesn't resolve against the session snapshot, NO suggestion is
 * made rather than falling through to a later (wronger) rule. The seed lists
 * restaurants/cafés BEFORE bakeries so "רולדין" lands on Dining Out, not
 * Groceries — and a broken Dining Out name must not send it to Groceries either.
 *
 * This module is PURE (no node builtins) because the webpack-bundled
 * `session-writer.ts` imports it — the fs merge-loader lives in
 * `category-rules-io.ts` (same split as `sync-decisions.ts`/`sync-decisions-io.ts`).
 * Suggestion-only by design: a matched rule pre-fills a `source: 'rule'` /
 * `confidence: 'medium'` suggestion on a review row — nothing rules-driven
 * imports without user approval.
 */
import { categoryAllowedForAmount, incomeOnlyMessage } from './category-policy.js';
import { normalizePayeeName } from './payee-names.js';
import { compileRulePattern } from './rule-pattern.js';
import type { SyncSessionCategory } from './types.js';

// ---------------------------------------------------------------------------
// Config shape (mirrors config/category-rules.schema.json)
// ---------------------------------------------------------------------------

export type CategoryRuleSign = 'outflow' | 'inflow';
export type CategoryRuleSource = 'review';

interface CategoryRuleBase {
  /** YNAB category NAME — resolved emoji/whitespace-tolerantly against the
   *  session's category snapshot at session time (see `findCategoryByName`). */
  categoryName: string;
  /** When set, the rule matches only transactions with that sign. */
  sign?: CategoryRuleSign;
  note?: string;
  /** Set to `'review'` when the app wrote this rule from a review correction. */
  source?: CategoryRuleSource;
}

/** A hand-written regex convention. */
export interface PatternCategoryRule extends CategoryRuleBase {
  /** Regex SOURCE compiled with the `iu` flags (case-insensitive, unlike
   *  provider-rules' `u`-only patterns) and tested against the trimmed RAW bank
   *  description OR the trimmed RESOLVED payee name. */
  pattern: string;
  payee?: never;
}

/** An exact-payee convention (after `normalizePayeeName`). */
export interface PayeeCategoryRule extends CategoryRuleBase {
  /** Exact payee name, matched after `normalizePayeeName`. */
  payee: string;
  pattern?: never;
}

/** One merchant convention. Provider-independent — these are conventions about
 *  MERCHANTS ("bakeries are groceries"), not about any bank's row format. */
export type CategoryConventionRule = PatternCategoryRule | PayeeCategoryRule;

/** The full config store: an ORDERED rule list (first match wins). */
export interface CategoryRules {
  /** Schema ref for editor validation. Ignored by the engine. */
  $schema?: string;
  rules: CategoryConventionRule[];
}

// ---------------------------------------------------------------------------
// Compilation + validation (invalid config fails LOUDLY, naming the rule)
// ---------------------------------------------------------------------------

function compilePattern(source: string, where: string): RegExp {
  return compileRulePattern(source, where, { errorPrefix: 'category-rules', flags: 'iu' });
}

/** The only keys a rule may carry (mirrors the schema's additionalProperties:false). */
const RULE_KEYS = ['pattern', 'payee', 'sign', 'categoryName', 'note', 'source'] as const;

const VALID_SIGNS = new Set<string>(['outflow', 'inflow']);
const VALID_SOURCES = new Set<string>(['review']);

/** One rule with its pre-compiled matcher — the batch form the matcher consumes. */
export interface CompiledCategoryRule {
  rule: CategoryConventionRule;
  re?: RegExp;
  normalizedPayee?: string;
}
export type CompiledCategoryRules = CompiledCategoryRule[];

/**
 * Compile one rule; throws a descriptive error naming the rule on any invalid
 * shape — a misspelled key (e.g. provider-rules' `descriptionPattern`) would
 * otherwise be silently ignored, exactly the silent-disable failure this
 * module promises to prevent.
 */
function compileRule(rule: unknown, i: number): CompiledCategoryRule {
  const where = `rules[${i}]`;
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    const got = rule === null ? 'null' : Array.isArray(rule) ? 'an array' : typeof rule;
    throw new Error(`category-rules: ${where} must be an object, got ${got}`);
  }
  for (const key of Object.keys(rule)) {
    if (!(RULE_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `category-rules: ${where} has unknown key "${key}" — known keys: ${RULE_KEYS.join(', ')}`
      );
    }
  }
  const r = rule as {
    pattern?: unknown;
    payee?: unknown;
    sign?: unknown;
    categoryName?: unknown;
    source?: unknown;
  };
  const hasPattern = r.pattern !== undefined;
  const hasPayee = r.payee !== undefined;
  if (hasPattern && hasPayee) {
    throw new Error(`category-rules: ${where} cannot have both "pattern" and "payee"`);
  }
  if (!hasPattern && !hasPayee) {
    throw new Error(`category-rules: ${where} must have either "pattern" or "payee"`);
  }
  if (r.sign !== undefined && (typeof r.sign !== 'string' || !VALID_SIGNS.has(r.sign))) {
    throw new Error(`category-rules: ${where} has invalid "sign" (must be "outflow" or "inflow")`);
  }
  if (r.source !== undefined && (typeof r.source !== 'string' || !VALID_SOURCES.has(r.source))) {
    throw new Error(`category-rules: ${where} has invalid "source" (must be "review")`);
  }
  if (typeof r.categoryName !== 'string' || r.categoryName.trim() === '') {
    // Named by position only: the pattern/payee can hold a value (DECISIONS #122).
    throw new Error(`category-rules: ${where} has an empty categoryName`);
  }

  if (hasPattern) {
    if (typeof r.pattern !== 'string') {
      throw new Error(`category-rules: ${where} is missing a string "pattern"`);
    }
    const re = compilePattern(r.pattern, where);
    return { rule: r as PatternCategoryRule, re };
  }

  if (typeof r.payee !== 'string' || normalizePayeeName(r.payee) === '') {
    throw new Error(`category-rules: ${where} has an empty payee`);
  }
  return { rule: r as PayeeCategoryRule, normalizedPayee: normalizePayeeName(r.payee) };
}

/**
 * Compile the whole store ONCE per batch (mirrors provider-rules' compile-per-
 * classify approach — `createSyncSession` compiles once and matches per row).
 * Throws a descriptive error naming the first invalid rule, so ALL shape/regex
 * errors surface at validation/compile time — matching itself never throws.
 */
export function compileCategoryRules(store: CategoryRules): CompiledCategoryRules {
  return store.rules.map((rule, i) => compileRule(rule, i));
}

/** Compile every rule; throws a descriptive error on the first invalid one. */
export function validateCategoryRules(store: CategoryRules): void {
  compileCategoryRules(store);
}

// ---------------------------------------------------------------------------
// Matching (pure)
// ---------------------------------------------------------------------------

function signForAmount(amount: number): CategoryRuleSign | null {
  if (amount < 0) return 'outflow';
  if (amount > 0) return 'inflow';
  return null;
}

/**
 * First rule whose pattern matches the trimmed bank description OR the trimmed
 * RESOLVED payee name (post-alias/rename — a learned rename must not hide a
 * convention that names the target), or whose `payee` matches the normalized
 * payee name exactly. Null when nothing matches. Takes the PRE-COMPILED rules
 * (compile once per batch, match per row).
 */
export function matchCategoryRule(
  description: string,
  payeeName: string,
  compiled: CompiledCategoryRules,
  amount?: number
): CategoryConventionRule | null {
  const desc = description.trim();
  const payee = payeeName.trim();
  const normPayee = normalizePayeeName(payee);
  const amountSign = amount === undefined ? undefined : signForAmount(amount);
  // Rows reaching the rule fallback usually resolved to the raw description
  // (payee === description) — skip the duplicate exec for that common case.
  const payeeDiffers = payee !== desc;
  for (const { rule, re, normalizedPayee } of compiled) {
    if (rule.sign !== undefined && rule.sign !== amountSign) continue;
    if (re) {
      if (re.test(desc) || (payeeDiffers && re.test(payee))) return rule;
    } else if (normalizedPayee !== undefined && normPayee === normalizedPayee) {
      return rule;
    }
  }
  return null;
}

export interface CategoryRuleResolution {
  rule: CategoryConventionRule;
  categoryId: string;
  /** The SNAPSHOT's display name (may differ from the rule's, e.g. carry an emoji). */
  categoryName: string;
}

/**
 * Match + resolve against the session's category snapshot in one step. The
 * FIRST matching rule is terminal: an unknown/ambiguous category name returns
 * null (no suggestion) instead of trying later rules — falling through would
 * hand רולדין to the bakery rule's Groceries exactly when the Dining Out name
 * is broken, the wrong-guess the rule ordering exists to prevent.
 */
export function resolveCategoryRule(
  description: string,
  payeeName: string,
  compiled: CompiledCategoryRules,
  categories: SyncSessionCategory[],
  amount?: number
): CategoryRuleResolution | null {
  const rule = matchCategoryRule(description, payeeName, compiled, amount);
  if (!rule) return null;
  const match = findCategoryByName(rule.categoryName, categories);
  if (!match) return null; // unknown or ambiguous name — never guess
  return { rule, categoryId: match.id, categoryName: match.name };
}

// ---------------------------------------------------------------------------
// Upsert (pure)
// ---------------------------------------------------------------------------

export interface PayeeCategoryRuleInput {
  payee: string;
  sign: CategoryRuleSign;
  categoryName: string;
}

/**
 * Idempotent pure upsert of an exact-payee rule written by the review UI.
 * Refuses income-only categories on outflows and unassignable internal categories
 * (`category-policy.ts`). If an app-written (`source: 'review'`) rule for the same
 * normalized payee and sign already exists, updates it in place (or returns the
 * same reference on a no-op). Otherwise prepends it so it is not shadowed by a
 * broader hand-written regex rule, keeping all other rules and their order intact.
 */
export function upsertPayeeCategoryRule(
  store: CategoryRules,
  input: PayeeCategoryRuleInput
): CategoryRules {
  const payee = input.payee.trim();
  const categoryName = input.categoryName.trim();
  const normPayee = normalizePayeeName(payee);
  if (!normPayee) {
    throw new Error('category-rules: payee must not be empty');
  }
  if (!categoryName) {
    throw new Error('category-rules: categoryName must not be empty');
  }
  const signedAmount = input.sign === 'outflow' ? -1 : 1;
  if (!categoryAllowedForAmount(categoryName, signedAmount)) {
    throw new Error(incomeOnlyMessage(categoryName));
  }

  const newRule: PayeeCategoryRule = {
    payee,
    sign: input.sign,
    categoryName,
    source: 'review',
  };

  const idx = store.rules.findIndex(
    (r) =>
      r.source === 'review' &&
      r.payee !== undefined &&
      r.sign === input.sign &&
      normalizePayeeName(r.payee) === normPayee
  );

  if (idx !== -1) {
    const existing = store.rules[idx] as PayeeCategoryRule;
    const compiledEarlier = compileCategoryRules({ ...store, rules: store.rules.slice(0, idx) });
    const shadowIdx = compiledEarlier.findIndex(({ rule, re, normalizedPayee }) => {
      if (rule.sign !== undefined && rule.sign !== input.sign) return false;
      if (re) return re.test(payee);
      return normalizedPayee !== undefined && normalizedPayee === normPayee;
    });
    if (existing.categoryName === categoryName && existing.payee === payee && shadowIdx === -1) {
      return store;
    }
    if (shadowIdx !== -1) {
      const nextRules = store.rules.filter((_, i) => i !== idx);
      nextRules.splice(shadowIdx, 0, newRule);
      return { ...store, rules: nextRules };
    }
    const nextRules = store.rules.map((r, i) => (i === idx ? newRule : r));
    return { ...store, rules: nextRules };
  }

  return { ...store, rules: [newRule, ...store.rules] };
}

// ---------------------------------------------------------------------------
// Category-name resolution (moved verbatim from session-writer.ts, which now
// imports it from here — ONE emoji-tolerant resolver, never a second copy)
// ---------------------------------------------------------------------------

/** Emoji/whitespace-tolerant normal form for category-name matching (YNAB names
 *  carry emoji prefixes like "🍎 Groceries"): letters/digits only, single-spaced,
 *  lowercased. */
export function normalizeCategoryName(name: string): string {
  return name
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

/** Look a rule's category NAME up in the session's category snapshot (non-hidden
 *  only — the snapshot already excludes hidden/deleted). Matches on the plain
 *  name or the "Group / Name" fullName. Null when nothing matches, and ALSO null
 *  when two DISTINCT categories share the normal form (e.g. "🍎 Groceries" and a
 *  bare "Groceries" in another group) — an ambiguous name falls through to the
 *  normal resolution instead of guessing by iteration order. */
export function findCategoryByName(
  wanted: string,
  categories: SyncSessionCategory[]
): { id: string; name: string } | null {
  const want = normalizeCategoryName(wanted);
  if (!want) return null;
  const matches = new Map<string, { id: string; name: string }>(); // keyed by id → distinct
  for (const group of categories) {
    for (const cat of group.categories) {
      if (
        normalizeCategoryName(cat.name) === want ||
        normalizeCategoryName(cat.fullName) === want
      ) {
        matches.set(cat.id, { id: cat.id, name: cat.name });
      }
    }
  }
  if (matches.size !== 1) return null; // 0 = unknown, ≥2 = ambiguous — never guess
  return matches.values().next().value ?? null;
}
