/**
 * Payee NAMES: how two names are compared (`normalizePayeeName`, `payeeNamesMatch`,
 * `findMatchingPayee`, sharing `MIN_PAYEE_MATCH_LENGTH`) and YNAB's transfer-payee label
 * (`isTransferPayeeName`, the parser, beside `transferPayeeLabel`, its one producer). Pure and
 * import-free, so it reaches client bundles (alias in `web/next.config.ts`).
 */

/**
 * Normalize payee name for matching
 * - Trims whitespace
 * - Converts to lowercase
 * - Handles Hebrew variations
 */
export function normalizePayeeName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      // Remove multiple spaces
      .replace(/\s+/g, ' ')
      // Normalize quote-like characters to an ASCII quote: Hebrew gershayim (U+05F4), double
      // prime (U+2033), and curly quotes (U+201C/U+201D) — so a בע״מ/בע"מ variant strips the
      // same as the ASCII form below regardless of which quote character the source used.
      .replace(/[״″“”]/g, '"')
      // Remove common suffixes that might vary
      .replace(/\s+(ltd|inc|llc|בע"מ|בעמ)\.?$/i, '')
  );
}

/** The shortest normalized payee name that may SUBSTRING-match another — a 1–2 char name
 *  (`BE`, `bit`'s siblings) is a false-positive magnet as a substring. Below this length a
 *  candidate is either skipped outright (`findMatchingPayee`) or restricted to an exact match
 *  (`payeeNamesMatch`). Shared by both so the threshold can't drift between them. */
export const MIN_PAYEE_MATCH_LENGTH = 3;

/**
 * Check if two payee names match using normalized substring comparison.
 * Returns true if either normalized name contains the other.
 */
export function payeeNamesMatch(
  providerDesc: string | null,
  ynabPayeeName: string | null
): boolean {
  if (!providerDesc || !ynabPayeeName) return false;

  const normProvider = normalizePayeeName(providerDesc);
  const normYnab = normalizePayeeName(ynabPayeeName);

  if (!normProvider || !normYnab) return false;

  // Same threshold as findMatchingPayee, but unlike that guard (which skips short candidates
  // entirely) an exact short match is still accepted here — this function gates the ±400 ILS
  // fuzzy tier, where a 1–2 char name (`BE`, `bit`'s siblings) is a false-positive magnet as
  // a substring, but two identical short names are still the same payee.
  if (normProvider.length < MIN_PAYEE_MATCH_LENGTH || normYnab.length < MIN_PAYEE_MATCH_LENGTH) {
    return normProvider === normYnab;
  }

  return normProvider.includes(normYnab) || normYnab.includes(normProvider);
}

/**
 * Find a matching existing YNAB payee name for a bank description using substring matching.
 * Returns the existing payee name if found, or null if no match.
 * Uses the same substring logic as payeeNamesMatch.
 * Only matches if the existing payee is at least 3 characters to avoid false positives.
 */
export function findMatchingPayee(
  bankDescription: string,
  existingPayees: string[]
): string | null {
  const normalizedDesc = normalizePayeeName(bankDescription);
  if (!normalizedDesc) return null;

  // Find the best match: prefer longest matching payee name (most specific)
  let bestMatch: string | null = null;
  let bestLength = 0;

  for (const payee of existingPayees) {
    const normalizedPayee = normalizePayeeName(payee);
    if (!normalizedPayee || normalizedPayee.length < MIN_PAYEE_MATCH_LENGTH) continue;

    // Skip if same as normalized description (no improvement)
    if (normalizedPayee === normalizedDesc) {
      return payee; // Exact match — return immediately
    }

    // Substring match: bank description contains YNAB payee name
    if (normalizedDesc.includes(normalizedPayee) && normalizedPayee.length > bestLength) {
      bestMatch = payee;
      bestLength = normalizedPayee.length;
    }
  }

  return bestMatch;
}

/**
 * True when `name` is YNAB's own transfer-payee label ("Transfer : <Account Name>") — never a
 * real payee. YNAB itself mints this string on every inter-account transfer it creates; our
 * own producers all go through `transferPayeeLabel` below. Sending either as a `payee_name`
 * to YNAB fabricates a bogus external payee (a transfer must go through `payee_id` instead —
 * see "Transfers" in docs/reference/sync-logic.md); persisting one as a learned alias's VALUE would
 * apply it as the highest-priority rename on every future sync, of every account, forever.
 *
 * A string test, not a structural one: elsewhere in this file a transfer is detected
 * structurally (`transfer_account_id` / `transferPayeeId`), but at the row/alias-store level
 * there is no such flag left to consult — only the display name survives. Anchored at the
 * start (so a genuine payee that merely CONTAINS "transfer", e.g. "Transferwise", is never
 * caught), case-insensitive, and tolerant of surrounding/inner whitespace around the colon.
 */
const TRANSFER_PAYEE_LABEL_RE = /^\s*transfer\s*:/i;

export function isTransferPayeeName(name?: string | null): boolean {
  return TRANSFER_PAYEE_LABEL_RE.test(name ?? '');
}

/**
 * The ONE producer of our transfer-payee display label — used by every place this app writes
 * one onto a row (`applyDirective`'s transfer branch in session-writer, the payee picker's
 * account pick), so the rule path and the manual path stay byte-identical and the parser
 * above sits next to its printer. The regex is deliberately looser than this format (it must
 * also swallow YNAB's own strings), so only this shared producer keeps the two paths equal.
 * Display-only: never sent to YNAB (transfers go through `payee_id`) and never learnable as
 * an alias (`isMeaningfulAlias` refuses transfer labels —).
 */
export function transferPayeeLabel(accountName: string): string {
  return `Transfer : ${accountName}`;
}
