/**
 * Config-driven provider-rules engine.
 *
 * Replaced the retired per-account scripts' hard-coded classifiers (`hapoalim-classify.ts`,
 * `create-onezero-session.ts`'s `classifyTransfer`, the isracard zero-amount filter,
 * the Employer-budget skip) with ONE pure engine driven by a JSON config: the gitignored
 * `config/provider-rules.json`. The committed `config/provider-rules.example.json` is a
 * copy-me template and is never read (DECISIONS #92).
 *
 * The classifier itself (`classifyProviderRows`) is pure and does no I/O: it takes
 * the provider id, the normalized rows, and the rules, and returns one
 * `RowDirective` per row (index-aligned). Target accounts stay YNAB account NAMES
 * here — name→id resolution (transfer_payee_id, category id) happens in the wiring,
 * not in this module.
 *
 * Anything not confidently matched stays `regular` (lands in review) — a wrong
 * transfer/skip silently corrupts the real budget, so the engine never guesses.
 */
import path from 'node:path';
import { lookupTarget, type TargetIndex } from './account-names.js';
import { ConfigFileError, readConfigFile } from './config-files.js';
import { compileRulePattern, describeRuleError } from './rule-pattern.js';
import type { ProviderTransaction, ResolvedRowDirective } from './types.js';

// ---------------------------------------------------------------------------
// Config shape (mirrors config/provider-rules.schema.json)
// ---------------------------------------------------------------------------

/** Description-driven inter-account transfer (e.g. Hapoalim "מקס איט" → Max - 7101). */
export interface TransferRule {
  /** Regex SOURCE tested (with the `u` flag) against the trimmed description. */
  descriptionPattern: string;
  /** Restrict to inflows (amount > 0) or outflows (amount < 0). Omit = both. */
  direction?: 'inflow' | 'outflow';
  /** Matches only when abs(amount) is STRICTLY greater than this (ports `Math.abs(amount) > 500`). */
  minAmount?: number;
  /** Matches only when abs(amount) is STRICTLY less than this. */
  maxAmount?: number;
  /** YNAB account NAME (resolution to transfer_payee_id happens in the wiring). */
  targetAccount: string;
  note?: string;
}

/** A memo-extracted payee matching this becomes a transfer instead of a payee override. */
export interface SelfTransferPattern {
  /** Regex SOURCE tested against the payee extracted from the memo's `לטובת:` clause. */
  payeePattern: string;
  targetAccount: string;
}

/**
 * Hapoalim-style memo extraction: rows whose description matches one of
 * `descriptionPatterns` get their real payee pulled from the memo
 * (`לטובת: <payee>. עבור: <purpose>`); the purpose becomes the YNAB memo.
 * When present for a provider, purpose extraction (`עבור:`) also applies to every
 * OTHER review-bound row (payee/category/regular) — matching the retired
 * create-hapoalim-session script's behavior of surfacing the purpose session-wide.
 */
export interface MemoPayeeRules {
  descriptionPatterns: string[];
  selfTransferPatterns?: SelfTransferPattern[];
}

/** CC-payment transfer to a specific card account. First match wins — list the
 *  more-specific rule (with `memoLast4`) BEFORE the general variant. */
export interface CardTransferRule {
  descriptionPattern: string;
  /** When set, matches only if the memo's card reference number ends in these 4 digits. */
  memoLast4?: string;
  targetAccount: string;
  note?: string;
}

/**
 * Batch rule for id-less CC payments (Hapoalim "כרטיסי אשראי ל"): for each DATE with
 * exactly 2 matching rows, the smaller abs(amount) → `smallerTargetAccount`, the
 * larger → `largerTargetAccount`. Any other count on a date leaves those rows
 * REGULAR (unresolved, land in review) — never guessed, never skipped.
 */
export interface CcSplitRule {
  descriptionPattern: string;
  smallerTargetAccount: string;
  largerTargetAccount: string;
  note?: string;
}

/** Pre-assign a named category (e.g. Hapoalim loan deductions → "Loan Payments"). */
export interface CategoryRule {
  descriptionPattern: string;
  categoryName: string;
  note?: string;
}

/** Exclude a row from import entirely (reported with the reason, never imported).
 *  ALL present conditions must hold; at least one condition is required. */
export interface SkipRule {
  descriptionPattern?: string;
  memoPattern?: string;
  /** When true, matches only rows whose amount is exactly 0. */
  zeroAmountOnly?: boolean;
  reason: string;
}

/** Rule groups for one provider. All groups optional. */
export interface ProviderRuleSet {
  transferRules?: TransferRule[];
  memoPayeeRules?: MemoPayeeRules;
  cardTransferRules?: CardTransferRule[];
  ccSplitRule?: CcSplitRule;
  categoryRules?: CategoryRule[];
  skipRules?: SkipRule[];
}

/** The full config store, keyed by provider id (`hapoalim`, `oneZero`, `isracard`, …). */
export interface ProviderRules {
  /** Schema ref for editor validation. Dropped on merge. */
  $schema?: string;
  providers: Record<string, ProviderRuleSet>;
}

// ---------------------------------------------------------------------------
// Output shape
// ---------------------------------------------------------------------------

/**
 * One classification decision per row. `memo` (when present) is the extracted
 * `עבור:` purpose — the wiring surfaces it as the YNAB memo on review-bound rows.
 * Transfer directives never carry it: direct-import transfers keep the raw
 * provider memo (old script behavior).
 */
export type RowDirective =
  | { kind: 'transfer'; targetAccount: string; memo?: string }
  | { kind: 'skip'; reason: string }
  | { kind: 'payee'; payee: string; memo?: string }
  | { kind: 'category'; categoryName: string; memo?: string }
  | { kind: 'regular'; memo?: string };

// ---------------------------------------------------------------------------
// Memo extraction helpers (ported from the retired hapoalim-classify.ts —
// self-contained copies, same semantics; this is their home now)
// ---------------------------------------------------------------------------

/**
 * Pull the real payee out of a memo of the form `לטובת: <payee>. עבור: <purpose>`.
 * Strips ONLY the sentence-ending period — never the dots inside an abbreviation
 * payee like "ק.ל. מסגרות דוגמה". Returns null when there is no `לטובת:` tag.
 */
export function extractPayeeFromMemo(memo: string | null | undefined): string | null {
  if (!memo) return null;
  const captured = memo.match(/לטובת:\s*(.+)/)?.[1];
  if (!captured) return null;
  const payee = (captured.split('עבור:')[0] ?? captured).trim().replace(/\.$/, '').trim();
  return payee.length > 0 ? payee : null;
}

/**
 * Pull the purpose out of a memo's `עבור: <purpose>` clause — it explains why the
 * payment was made and is surfaced as the YNAB transaction memo. Returns null when
 * there is no `עבור:` tag. Strips only the trailing sentence period.
 */
export function extractPurposeFromMemo(memo: string | null | undefined): string | null {
  if (!memo) return null;
  const captured = memo.match(/עבור:\s*(.+)/)?.[1];
  if (!captured) return null;
  const purpose = captured.trim().replace(/\.$/, '').trim();
  return purpose.length > 0 ? purpose : null;
}

/**
 * `מזהה <digits>` (optionally `מזהה: ` / `מזהה - `) — the card-id label Hapoalim's CC-payment memos use.
 * ONE `[\s:-]*` class between label and digits, deliberately: two `\s*` runs around an optional
 * `[:-]?` backtrack quadratically on a memo with no digit run after the label (19 s at 200k
 * spaces — memos are bank-controlled and unbounded); a single class matches one way only.
 */
const LABELLED_CARD_REF = /מזהה[\s:-]*(\d{4,})/;

/**
 * Some CC-payment memos embed the paying card via an id/reference number whose LAST FOUR digits
 * are the card suffix — e.g. "עבור: מזהה 900007109." → "7109". Prefers the number labelled
 * `מזהה`; otherwise the LAST 4+-digit run in the memo (reference numbers are EXPECTED to trail
 * and dates/amounts to lead — every observed memo carries only the labelled id, so the fallback
 * is defensive; taking the FIRST run would let a leading date win and the specific `memoLast4`
 * rule miss). A wrong extraction fails safe: no `memoLast4` rule matches and the anchored
 * fallback leaves the row in review. `null` when the memo has no 4+-digit number.
 */
export function extractCardRefLast4(memo: string | null | undefined): string | null {
  if (!memo) return null;
  const labelled = memo.match(LABELLED_CARD_REF)?.[1];
  if (labelled) return labelled.slice(-4);
  const runs = memo.match(/\d{4,}/g);
  const last = runs?.at(-1);
  return last ? last.slice(-4) : null;
}

// ---------------------------------------------------------------------------
// Compilation + validation (invalid config fails LOUDLY, naming the rule)
// ---------------------------------------------------------------------------

function compilePattern(source: string, where: string): RegExp {
  return compileRulePattern(source, where, { errorPrefix: 'provider-rules', flags: 'u' });
}

interface CompiledRuleSet {
  skipRules: Array<{ rule: SkipRule; descRe: RegExp | null; memoRe: RegExp | null }>;
  cardTransferRules: Array<{ rule: CardTransferRule; descRe: RegExp }>;
  ccSplitRule: { rule: CcSplitRule; descRe: RegExp } | null;
  transferRules: Array<{ rule: TransferRule; descRe: RegExp }>;
  memoPayeeRules: {
    descRes: RegExp[];
    selfTransfers: Array<{ payeeRe: RegExp; targetAccount: string }>;
  } | null;
  categoryRules: Array<{ rule: CategoryRule; descRe: RegExp }>;
}

/** The only keys a rule set may carry (mirrors the schema's additionalProperties:false).
 *  `satisfies` pins every entry to a real `ProviderRuleSet` key, so a renamed/7th
 *  group can't silently drift out of this list. */
const RULE_GROUP_KEYS = [
  'transferRules',
  'memoPayeeRules',
  'cardTransferRules',
  'ccSplitRule',
  'categoryRules',
  'skipRules',
] as const satisfies readonly (keyof ProviderRuleSet)[];

/**
 * Reject a malformed rule-set VALUE (null/array/non-object) and any unknown group
 * key — a misspelled group (`transferRule`) would otherwise be silently ignored,
 * exactly the silent-disable failure this module promises to prevent.
 */
function assertRuleSetShape(provider: string, ruleSet: unknown): void {
  if (typeof ruleSet !== 'object' || ruleSet === null || Array.isArray(ruleSet)) {
    const got = ruleSet === null ? 'null' : Array.isArray(ruleSet) ? 'an array' : typeof ruleSet;
    throw new Error(
      `provider-rules: provider "${provider}" rule set must be an object, got ${got}`
    );
  }
  for (const key of Object.keys(ruleSet)) {
    if (!(RULE_GROUP_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `provider-rules: provider "${provider}" has unknown rule group "${key}" — known groups: ${RULE_GROUP_KEYS.join(', ')}`
      );
    }
  }
}

/** Compile one provider's rule set; throws a descriptive error on any invalid rule. */
function compileRuleSet(provider: string, ruleSet: ProviderRuleSet): CompiledRuleSet {
  assertRuleSetShape(provider, ruleSet);
  const at = (group: string, i?: number): string =>
    i === undefined ? `provider "${provider}" ${group}` : `provider "${provider}" ${group}[${i}]`;

  const skipRules = (ruleSet.skipRules ?? []).map((rule, i) => {
    if (
      rule.descriptionPattern === undefined &&
      rule.memoPattern === undefined &&
      !rule.zeroAmountOnly
    ) {
      throw new Error(
        `provider-rules: ${at('skipRules', i)} has no condition — set descriptionPattern, memoPattern, or zeroAmountOnly`
      );
    }
    return {
      rule,
      descRe:
        rule.descriptionPattern !== undefined
          ? compilePattern(rule.descriptionPattern, at('skipRules', i))
          : null,
      memoRe:
        rule.memoPattern !== undefined
          ? compilePattern(rule.memoPattern, at('skipRules', i))
          : null,
    };
  });

  const cardTransferRules = (ruleSet.cardTransferRules ?? []).map((rule, i) => ({
    rule,
    descRe: compilePattern(rule.descriptionPattern, at('cardTransferRules', i)),
  }));

  const ccSplitRule = ruleSet.ccSplitRule
    ? {
        rule: ruleSet.ccSplitRule,
        descRe: compilePattern(ruleSet.ccSplitRule.descriptionPattern, at('ccSplitRule')),
      }
    : null;

  const transferRules = (ruleSet.transferRules ?? []).map((rule, i) => ({
    rule,
    descRe: compilePattern(rule.descriptionPattern, at('transferRules', i)),
  }));

  const memoPayeeRules = ruleSet.memoPayeeRules
    ? {
        descRes: ruleSet.memoPayeeRules.descriptionPatterns.map((p, i) =>
          compilePattern(p, at('memoPayeeRules.descriptionPatterns', i))
        ),
        selfTransfers: (ruleSet.memoPayeeRules.selfTransferPatterns ?? []).map((s, i) => ({
          payeeRe: compilePattern(s.payeePattern, at('memoPayeeRules.selfTransferPatterns', i)),
          targetAccount: s.targetAccount,
        })),
      }
    : null;

  const categoryRules = (ruleSet.categoryRules ?? []).map((rule, i) => ({
    rule,
    descRe: compilePattern(rule.descriptionPattern, at('categoryRules', i)),
  }));

  return {
    skipRules,
    cardTransferRules,
    ccSplitRule,
    transferRules,
    memoPayeeRules,
    categoryRules,
  };
}

/** Compile every provider's patterns; throws a descriptive error on the first invalid rule. */
export function validateProviderRules(rules: ProviderRules): void {
  for (const [provider, ruleSet] of Object.entries(rules.providers)) {
    compileRuleSet(provider, ruleSet);
  }
}

// ---------------------------------------------------------------------------
// The classifier (pure)
// ---------------------------------------------------------------------------

/** `{ memo: purpose }` when a `עבור:` purpose exists (and memo extraction is on), else `{}`. */
function purposeMemo(compiled: CompiledRuleSet, row: ProviderTransaction): { memo?: string } {
  if (!compiled.memoPayeeRules) return {};
  const purpose = extractPurposeFromMemo(row.memo);
  return purpose !== null ? { memo: purpose } : {};
}

/**
 * Classify a provider's rows against its configured rules — one directive per row,
 * index-aligned. Batch-aware: the cc-split rule needs the whole array (it pairs
 * rows per date). Precedence within a row: skip → card-transfer/cc-split →
 * transfer → memo-payee (self-transfer → transfer; else payee override + purpose
 * memo) → category → regular. A provider with no configured rules (or an unknown
 * provider) classifies everything `regular`.
 */
export function classifyProviderRows(
  provider: string,
  rows: ProviderTransaction[],
  rules: ProviderRules
): RowDirective[] {
  const ruleSet = rules.providers[provider];
  // ABSENT provider → everything regular. A PRESENT-but-malformed entry (e.g. a
  // JSON null) falls through to compileRuleSet's shape assertion and fails loudly.
  if (ruleSet === undefined) return rows.map((): RowDirective => ({ kind: 'regular' }));
  const compiled = compileRuleSet(provider, ruleSet);

  const directives: Array<RowDirective | null> = rows.map(() => null);
  /** Rows whose winning (non-batch) match is the cc-split rule — resolved after the loop. */
  const splitIdxs: number[] = [];

  rows.forEach((row, i) => {
    const desc = row.description.trim();

    // 1. Skip rules — all present conditions must hold.
    for (const { rule, descRe, memoRe } of compiled.skipRules) {
      if (rule.zeroAmountOnly && row.amount !== 0) continue;
      if (descRe && !descRe.test(desc)) continue;
      if (memoRe && !memoRe.test(row.memo ?? '')) continue;
      directives[i] = { kind: 'skip', reason: rule.reason };
      return;
    }

    // 2. CC-payment transfers to specific cards — first match wins, so the
    //    more-specific rule (with memoLast4) must be listed before the general one.
    for (const { rule, descRe } of compiled.cardTransferRules) {
      if (!descRe.test(desc)) continue;
      if (rule.memoLast4 !== undefined && extractCardRefLast4(row.memo) !== rule.memoLast4)
        continue;
      directives[i] = { kind: 'transfer', targetAccount: rule.targetAccount };
      return;
    }

    // 2b. Id-less CC payments — collected here, paired per date after the loop.
    if (compiled.ccSplitRule?.descRe.test(desc)) {
      splitIdxs.push(i);
      return;
    }

    // 3. Description-driven transfers.
    for (const { rule, descRe } of compiled.transferRules) {
      if (!descRe.test(desc)) continue;
      if (rule.direction === 'inflow' && row.amount <= 0) continue;
      if (rule.direction === 'outflow' && row.amount >= 0) continue;
      if (rule.minAmount !== undefined && Math.abs(row.amount) <= rule.minAmount) continue;
      if (rule.maxAmount !== undefined && Math.abs(row.amount) >= rule.maxAmount) continue;
      directives[i] = { kind: 'transfer', targetAccount: rule.targetAccount };
      return;
    }

    // 4. Memo-derived payee (Hapoalim generic bank labels).
    if (compiled.memoPayeeRules?.descRes.some((re) => re.test(desc))) {
      const payee = extractPayeeFromMemo(row.memo);
      if (payee !== null) {
        const self = compiled.memoPayeeRules.selfTransfers.find((s) => s.payeeRe.test(payee));
        if (self) {
          directives[i] = { kind: 'transfer', targetAccount: self.targetAccount };
          return;
        }
        directives[i] = { kind: 'payee', payee, ...purposeMemo(compiled, row) };
        return;
      }
      // No extractable payee → fall through (category, then regular).
    }

    // 5. Category pre-assignment.
    for (const { rule, descRe } of compiled.categoryRules) {
      if (!descRe.test(desc)) continue;
      directives[i] = {
        kind: 'category',
        categoryName: rule.categoryName,
        ...purposeMemo(compiled, row),
      };
      return;
    }

    // 6. Ordinary reviewable row.
    directives[i] = { kind: 'regular', ...purposeMemo(compiled, row) };
  });

  // Resolve the cc-split batch: per DATE, exactly 2 rows → smaller abs(amount) to
  // the smaller-target card, larger to the larger-target. Ties keep input order
  // (first row counts as the smaller — ports the old `<=` comparison). Any other
  // count on a date leaves those rows REGULAR (never guessed, never skipped).
  if (compiled.ccSplitRule && splitIdxs.length > 0) {
    const { rule } = compiled.ccSplitRule;
    const byDate = new Map<string, number[]>();
    for (const i of splitIdxs) {
      const date = rows[i]!.date;
      const idxs = byDate.get(date) ?? [];
      idxs.push(i);
      byDate.set(date, idxs);
    }
    for (const idxs of byDate.values()) {
      if (idxs.length !== 2) {
        for (const i of idxs)
          directives[i] = { kind: 'regular', ...purposeMemo(compiled, rows[i]!) };
        continue;
      }
      const [i0, i1] = idxs as [number, number];
      const smaller = Math.abs(rows[i0]!.amount) <= Math.abs(rows[i1]!.amount) ? i0 : i1;
      const larger = smaller === i0 ? i1 : i0;
      directives[smaller] = { kind: 'transfer', targetAccount: rule.smallerTargetAccount };
      directives[larger] = { kind: 'transfer', targetAccount: rule.largerTargetAccount };
    }
  }

  return directives.map((d): RowDirective => d ?? { kind: 'regular' });
}

// ---------------------------------------------------------------------------
// Directive resolution (names → ids) — pure; the wiring builds the target map
// from a once-per-run YNAB accounts fetch.
// ---------------------------------------------------------------------------

/** One configured transfer-target reference, with enough provenance to name the rule in an error. */
export interface TransferTargetRef {
  provider: string;
  /** The rule group the name came from (e.g. `transferRules`, `ccSplitRule.smallerTargetAccount`). */
  group: string;
  targetAccount: string;
}

/**
 * Every YNAB account NAME the config's transfer-producing rules can emit — the
 * exact set `resolveDirectives` may later look up. Mirrors the four shapes that
 * carry a target: `transferRules`, `cardTransferRules`,
 * `memoPayeeRules.selfTransferPatterns`, and `ccSplitRule`'s two targets.
 *
 * Exists so the wiring can validate ALL configured targets against the budget's
 * open accounts up front and fail the run loudly on a miss, instead of the row
 * silently degrading to regular at classification time — a stale account name
 * (e.g. the budget renamed "Max - 7101" to "Max - 7101 (A)") disabled the
 * card-payment rules for months with only an invisible stderr diagnostic.
 * Silently-disabled rules are the failure mode this validation exists to prevent.
 */
export function collectTransferTargetRefs(rules: ProviderRules): TransferTargetRef[] {
  const refs: TransferTargetRef[] = [];
  for (const [provider, ruleSet] of Object.entries(rules.providers)) {
    const add = (group: string, targetAccount: string): void => {
      refs.push({ provider, group, targetAccount });
    };
    for (const rule of ruleSet.transferRules ?? []) add('transferRules', rule.targetAccount);
    for (const rule of ruleSet.cardTransferRules ?? []) {
      add('cardTransferRules', rule.targetAccount);
    }
    for (const rule of ruleSet.memoPayeeRules?.selfTransferPatterns ?? []) {
      add('memoPayeeRules.selfTransferPatterns', rule.targetAccount);
    }
    if (ruleSet.ccSplitRule) {
      add('ccSplitRule.smallerTargetAccount', ruleSet.ccSplitRule.smallerTargetAccount);
      add('ccSplitRule.largerTargetAccount', ruleSet.ccSplitRule.largerTargetAccount);
    }
  }
  return refs;
}

/**
 * Resolve `transfer` directives' target-account NAMES into the ids
 * `createSyncSession` consumes (`transferPayeeId`/`transferAccountId`), keeping
 * every other directive kind unchanged. The name goes through `lookupTarget`
 * (tolerant of whitespace and Unicode form) and the row carries the
 * budget's own spelling. An unresolvable or AMBIGUOUS name (renamed/closed
 * account, typo in the config, two open accounts sharing the normalised name)
 * degrades to `{ kind: 'regular' }` — the row lands in review as an ordinary
 * row instead of guessing a target — and reports the name via `onUnresolved`
 * so the run's diagnostics surface it.
 */
export function resolveDirectives(
  directives: RowDirective[],
  targets: TargetIndex,
  onUnresolved?: (targetAccount: string) => void
): ResolvedRowDirective[] {
  return directives.map((d): ResolvedRowDirective => {
    if (d.kind !== 'transfer') return d;
    const found = lookupTarget(d.targetAccount, targets);
    if (found.status !== 'resolved') {
      onUnresolved?.(d.targetAccount);
      return { kind: 'regular' };
    }
    return {
      kind: 'transfer',
      transferPayeeId: found.target.transferPayeeId,
      transferAccountId: found.target.accountId,
      transferAccountName: found.target.name,
    };
  });
}

// ---------------------------------------------------------------------------
// Store I/O: only the gitignored live file is read, never the committed template. A missing
// file means no rules (like a missing accounts.json); a PRESENT but broken file (unreadable,
// bad JSON, against its schema, invalid regex) fails loudly with a `ConfigFileError` —
// silently ignoring a corrupt rules file would silently disable classification. The schema
// check is the shared one (`config-files.ts`); the engine's own checks (patterns compile, a
// skip rule has a condition, no unknown rule group) run after it.
// ---------------------------------------------------------------------------

const EMPTY_RULES: ProviderRules = { providers: {} };

function getConfigDir(configDir?: string): string {
  return configDir ?? path.join(process.cwd(), 'config');
}

/**
 * Read the live file (`provider-rules.json`) and check it: the schema first, then every rule
 * the engine compiles. `missing` when there is no file; a `ConfigFileError` for any problem.
 * `warnings` are the keys the schema does not know, which the engine passes over.
 */
export async function readProviderRulesFile(
  configDir?: string
): Promise<{ status: 'missing' } | { status: 'ok'; rules: ProviderRules; warnings: string[] }> {
  const read = await readConfigFile(getConfigDir(configDir), 'provider-rules');
  if (read.status === 'missing') return read;
  // `$schema` is dropped; the schema guarantees `providers` is an object.
  const store: ProviderRules = { providers: { ...(read.doc as ProviderRules).providers } };
  try {
    validateProviderRules(store);
  } catch (error) {
    throw new ConfigFileError('provider-rules', describeRuleError('provider-rules', error), {
      cause: error,
    });
  }
  return { status: 'ok', rules: store, warnings: read.warnings };
}

/** The rules from the live file; a missing file means no rules (`readProviderRulesFile`). */
export async function loadProviderRules(configDir?: string): Promise<ProviderRules> {
  const read = await readProviderRulesFile(configDir);
  return read.status === 'missing' ? { providers: { ...EMPTY_RULES.providers } } : read.rules;
}
