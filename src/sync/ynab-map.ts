/**
 * Pure mappers from YNAB API response shapes → the shared `src/sync` types.
 * Extracted from the `scripts/create-*-session.ts` idiom so
 * the spawned sync CLI and any other caller share one tested transform — the CLI
 * itself is Puppeteer-coupled and can't be unit-tested, so the logic lives here.
 *
 * Inputs are typed structurally (only the fields we read) to keep `src/sync`
 * decoupled from the `mcp-servers/ynab` response types.
 */

import { isUnassignableInternalCategory } from './category-policy.js';
import { isTransferPayeeName } from './matcher.js';
import type { YnabTransaction, YnabSubTransaction, SyncSessionCategory } from './types.js';

export interface RawYnabTxn {
  id: string;
  date: string;
  amount: number;
  payee_name: string | null;
  memo: string | null;
  import_id: string | null;
  category_id?: string | null;
  category_name?: string | null;
  cleared?: 'cleared' | 'uncleared' | 'reconciled';
  deleted?: boolean;
  subtransactions?: RawYnabSubTxn[];
  transfer_account_id?: string | null;
  matched_transaction_id?: string | null;
}

/** A split line as read back from the YNAB API, before mapping to `YnabSubTransaction`. */
export interface RawYnabSubTxn {
  id: string;
  amount: number;
  memo: string | null;
  payee_name: string | null;
  category_id: string | null;
  category_name: string | null;
  transfer_account_id: string | null;
  deleted?: boolean;
}

export interface RawCategory {
  id: string;
  name: string;
  hidden?: boolean;
  deleted?: boolean;
}

export interface RawCategoryGroup {
  id: string;
  name: string;
  hidden?: boolean;
  deleted?: boolean;
  categories: RawCategory[];
}

export interface RawPayee {
  name: string;
  deleted?: boolean;
  transfer_account_id?: string | null;
}

/** Non-deleted transactions, mapped to the matcher's `YnabTransaction`. */
export function mapYnabTransactions(txns: RawYnabTxn[]): YnabTransaction[] {
  return txns
    .filter((t) => !t.deleted)
    .map((t) => {
      const subs: YnabSubTransaction[] = (t.subtransactions ?? [])
        .filter((s) => !s.deleted)
        .map((s) => ({
          id: s.id,
          amount: s.amount,
          category_id: s.category_id,
          category_name: s.category_name,
          memo: s.memo,
          payee_name: s.payee_name,
          transfer_account_id: s.transfer_account_id,
        }));

      return {
        id: t.id,
        date: t.date,
        amount: t.amount,
        payee_name: t.payee_name,
        memo: t.memo,
        import_id: t.import_id,
        category_id: t.category_id ?? null,
        category_name: t.category_name ?? null,
        cleared: t.cleared ?? 'uncleared',
        // Conditional spread, keyed on non-empty `subs` — NOT `t.subtransactions` presence —
        // so this is emitted ONLY when there is at least one live (non-deleted) sub-line.
        // (a) Output for a non-split transaction stays byte-identical to before this field
        //     existed, so the pre-existing `toEqual` assertions above stay green unedited —
        //     that is the regression signal for this change.
        // (b) Session JSON on disk gains no `"subtransactions": []` noise on every ordinary
        //     (non-split) row. `exactOptionalPropertyTypes` (src/**) forbids `key: undefined`
        //     as an alternative, so a conditional spread is the only compliant way to make a
        //     key truly absent rather than present-with-undefined.
        ...(subs.length > 0 ? { subtransactions: subs } : {}),
        // Same conditional-spread convention, same reasons — a non-transfer's mapped output
        // stays byte-identical to before this field existed. Truthy check (not `!= null`) so an
        // explicit `transfer_account_id: null` (the ordinary, non-transfer API shape) also omits
        // the key rather than round-tripping a `null` nobody needs.
        ...(t.transfer_account_id ? { transfer_account_id: t.transfer_account_id } : {}),
        // Same convention again. Without it the schedule-merge tier (`matchTransactions`, priority
        // 5.5) can never see a row YNAB merged our import into.
        ...(t.matched_transaction_id ? { matched_transaction_id: t.matched_transaction_id } : {}),
      };
    });
}

/**
 * Visible category groups → the session's grouped snapshot (hidden/deleted + empty groups dropped).
 *
 * Also drops YNAB's unassignable internals (`Uncategorized`, `Deferred Income SubCategory`), which
 * the API reports as ordinary visible categories even though no transaction can be assigned to
 * them — they were being offered in the review UI's picker. `Inflow: Ready to Assign` stays: it is
 * genuinely assignable on income rows, and its sign restriction is enforced per-transaction (see
 * `category-policy.ts`).
 */
export function mapCategories(groups: RawCategoryGroup[]): SyncSessionCategory[] {
  return groups
    .filter((g) => !g.hidden && !g.deleted)
    .map((g) => ({
      groupName: g.name,
      groupId: g.id,
      categories: g.categories
        .filter((c) => !c.hidden && !c.deleted)
        .map((c) => ({ id: c.id, name: c.name, fullName: `${g.name} / ${c.name}` }))
        // Group-qualified, so a user category that happens to be called "Uncategorized" survives.
        .filter((c) => !isUnassignableInternalCategory(c.fullName)),
    }))
    .filter((g) => g.categories.length > 0);
}

/**
 * Real (non-deleted, non-transfer) payee names for autocomplete.
 *
 * `transfer_account_id` catches YNAB's own transfer pseudo-payees; `isTransferPayeeName` catches
 * a genuine external payee whose NAME merely looks like a transfer (e.g. "Transfer : Checking -
 * One Zero") — such a payee is never real regardless of what YNAB's structural flag says, and
 * offering it here is how a fabricated one gets picked again by hand (see its doc comment).
 */
export function mapPayees(payees: RawPayee[]): string[] {
  return payees
    .filter((p) => !p.deleted && !p.transfer_account_id && !isTransferPayeeName(p.name))
    .map((p) => p.name);
}
