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
import { compileRulePattern } from './rule-pattern.js';
import type { SyncSessionCategory } from './types.js';

// ---------------------------------------------------------------------------
// Config shape (mirrors config/category-rules.schema.json)
// ---------------------------------------------------------------------------

/** One merchant convention. Provider-independent — these are conventions about
 *  MERCHANTS ("bakeries are groceries"), not about any bank's row format. */
export interface CategoryConventionRule {
  /** Regex SOURCE compiled with the `iu` flags (case-insensitive, unlike
   *  provider-rules' `u`-only patterns) and tested against the trimmed RAW bank
   *  description OR the trimmed RESOLVED payee name. */
  pattern: string;
  /** YNAB category NAME — resolved emoji/whitespace-tolerantly against the
   *  session's category snapshot at session time (see `findCategoryByName`). */
  categoryName: string;
  note?: string;
}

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

/** The only keys a rule may carry (mirrors the schema's additionalProperties:false).
 *  `satisfies` pins every entry to a real `CategoryConventionRule` key, so a
 *  renamed field can't silently drift out of this list. */
const RULE_KEYS = [
  'pattern',
  'categoryName',
  'note',
] as const satisfies readonly (keyof CategoryConventionRule)[];

/** One rule with its pre-compiled regex — the batch form the matcher consumes. */
export interface CompiledCategoryRule {
  rule: CategoryConventionRule;
  re: RegExp;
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
  const r = rule as Partial<CategoryConventionRule>;
  if (typeof r.pattern !== 'string') {
    throw new Error(`category-rules: ${where} is missing a string "pattern"`);
  }
  const re = compilePattern(r.pattern, where);
  if (typeof r.categoryName !== 'string' || r.categoryName.trim() === '') {
    // Named by position only: the pattern can hold a value (DECISIONS #122).
    throw new Error(`category-rules: ${where} has an empty categoryName`);
  }
  return { rule: r as CategoryConventionRule, re };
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

/**
 * First rule whose pattern matches the trimmed bank description OR the trimmed
 * RESOLVED payee name (post-alias/rename — a learned rename must not hide a
 * convention that names the target). Null when nothing matches. Takes the
 * PRE-COMPILED rules (compile once per batch, match per row).
 */
export function matchCategoryRule(
  description: string,
  payeeName: string,
  compiled: CompiledCategoryRules
): CategoryConventionRule | null {
  const desc = description.trim();
  const payee = payeeName.trim();
  // Rows reaching the rule fallback usually resolved to the raw description
  // (payee === description) — skip the duplicate exec for that common case.
  const payeeDiffers = payee !== desc;
  for (const { rule, re } of compiled) {
    if (re.test(desc) || (payeeDiffers && re.test(payee))) return rule;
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
  categories: SyncSessionCategory[]
): CategoryRuleResolution | null {
  const rule = matchCategoryRule(description, payeeName, compiled);
  if (!rule) return null;
  const match = findCategoryByName(rule.categoryName, categories);
  if (!match) return null; // unknown or ambiguous name — never guess
  return { rule, categoryId: match.id, categoryName: match.name };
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
