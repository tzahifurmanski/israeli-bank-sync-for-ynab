/**
 * Resolving a provider rule's target-account NAME against the budget's accounts.
 *
 * A rule names its transfer target by the YNAB account name. A purely cosmetic change in the
 * budget (a double space collapsed, a trailing space, a non-breaking space, a different Unicode
 * form of a Hebrew letter) used to break the match silently. Both sides are now compared after
 * ONE normalisation: Unicode NFC, every run of whitespace (a non-breaking space included)
 * collapsed to one space, trimmed. Nothing else is folded: case, punctuation and the
 * `(A)`/`(OZ)` suffix still have to match, so a real rename still fails loud.
 *
 * Every site that looks a target name up goes through `lookupTarget`, and the source guard in
 * `account-names.test.ts` fails a raw-name comparison. Two open accounts that normalise to the
 * same name make a target that matches them AMBIGUOUS: it never resolves, because the code must
 * not guess which account a transfer belongs to.
 */

/** NFC, whitespace runs (including U+00A0 and other Unicode spaces) to one space, trimmed. */
export function normalizeAccountName(name: string): string {
  return name.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** The fields of a YNAB account this module reads (structurally a subset of `YnabAccountRaw`). */
export interface TargetAccount {
  id: string;
  name: string;
  transfer_payee_id: string;
  deleted: boolean;
  closed: boolean;
}

export interface OpenTarget {
  accountId: string;
  transferPayeeId: string;
  /** The budget's own spelling, which the review row shows. */
  name: string;
}

/** The budget's accounts, keyed by normalised name. */
export interface TargetIndex {
  open: ReadonlyMap<string, readonly OpenTarget[]>;
  /** Closed (not deleted) accounts, so a miss can say "closed in YNAB". */
  closed: ReadonlySet<string>;
}

export function indexAccounts(accounts: readonly TargetAccount[]): TargetIndex {
  const open = new Map<string, OpenTarget[]>();
  const closed = new Set<string>();
  for (const a of accounts) {
    if (a.deleted) continue;
    const key = normalizeAccountName(a.name);
    if (a.closed) {
      closed.add(key);
      continue;
    }
    const list = open.get(key) ?? [];
    list.push({ accountId: a.id, transferPayeeId: a.transfer_payee_id, name: a.name });
    open.set(key, list);
  }
  return { open, closed };
}

export type TargetLookup =
  | {
      status: 'resolved';
      target: OpenTarget;
      /** True when the rule's text equals the budget's name byte for byte. */
      exact: boolean;
    }
  | { status: 'ambiguous'; names: string[] }
  | { status: 'missing'; closed: boolean };

/** The one place a rule's target name meets the budget's accounts. */
export function lookupTarget(name: string, index: TargetIndex): TargetLookup {
  const key = normalizeAccountName(name);
  const matches = index.open.get(key) ?? [];
  if (matches.length === 1) {
    const target = matches[0] as OpenTarget;
    return { status: 'resolved', target, exact: target.name === name };
  }
  if (matches.length > 1) return { status: 'ambiguous', names: matches.map((m) => m.name) };
  return { status: 'missing', closed: index.closed.has(key) };
}

/** An account name without its trailing `(...)` suffix, lower case, for the "close names" hint. */
function baseKey(name: string): string {
  return normalizeAccountName(name)
    .replace(/\s*\([^)]*\)$/, '')
    .toLowerCase();
}

/**
 * Open account names that look like a missed target: the same name apart from case or the
 * `(A)`-style suffix, or one containing the other. Names only, in the budget's order.
 */
export function closeNames(name: string, index: TargetIndex, limit = 3): string[] {
  const want = baseKey(name);
  if (!want) return [];
  const found: string[] = [];
  for (const targets of index.open.values()) {
    for (const t of targets) {
      const have = baseKey(t.name);
      if (!have) continue; // a name that is only a bracketed suffix is close to nothing
      if (have === want || have.includes(want) || want.includes(have)) found.push(t.name);
    }
  }
  return found.slice(0, limit);
}
