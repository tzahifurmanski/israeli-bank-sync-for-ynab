'use client';

import { toast } from 'sonner';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { categoryAllowedForAmount } from '@sync/category-policy';
import { isTransferPayeeName, normalizePayeeName } from '@sync/payee-names';
import type { CategoryRuleSign } from '@sync/category-rules';
import type {
  CategorySuggestion,
  CategorySuggestionSource,
  RowUpdate,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
} from '@sync/types';

export interface CategoryRuleOfferInput {
  previousCategoryId: string | null;
  previousSuggestionSource?: CategorySuggestionSource | null;
  previousSuggestionRuleKind?: CategorySuggestion['ruleKind'] | undefined;
  hasSplitSuggestion?: boolean;
  payeeHandEdited?: boolean;
  categoryId: string;
  categoryName: string;
  payeeName: string;
  amount: number;
}

async function saveCategoryRule(payload: {
  payee: string;
  sign: CategoryRuleSign;
  categoryName: string;
}): Promise<void> {
  try {
    const res = await apiFetch('/api/category-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      toast.success(`Rule saved: ${payload.payee} → ${payload.categoryName}`);
      return;
    }
    // silent-ok: failureText falls back to the status code when no JSON error body is present.
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    toast.error(failureText(res, body?.error, 'Failed to save category rule'));
  } catch {
    toast.error('Failed to save category rule');
  }
}

/**
 * After a person picks a category on a row that had none, or changes a suggested one,
 * offer "Always categorise <payee> as <category>". Accepting writes an exact-payee rule
 * for the same sign.
 *
 * Suppressed when the saved rule could not apply on the next sync:
 * - YNAB history / learned alias (`previousSuggestionSource === 'payee_history'`) and
 *   history split suggestions (`hasSplitSuggestion`) run before category rules in
 *   `resolvePayeeAndCategory`;
 * - an unlearned hand-edited payee (`payeeHandEdited`) will not match an exact-payee rule
 *   until an import captures its alias.
 */
function prepareCategoryRuleOffer(input: CategoryRuleOfferInput): {
  payee: string;
  sign: CategoryRuleSign;
  categoryName: string;
  normPayee: string;
} | null {
  const {
    previousCategoryId,
    previousSuggestionSource,
    previousSuggestionRuleKind,
    hasSplitSuggestion,
    payeeHandEdited,
    categoryId,
    categoryName,
    payeeName,
    amount,
  } = input;
  if (previousCategoryId !== null && categoryId === previousCategoryId) return null;
  if (previousSuggestionSource === 'payee_history') return null;
  if (previousSuggestionSource === 'rule' && previousSuggestionRuleKind === 'provider') return null;
  if (hasSplitSuggestion) return null;
  if (payeeHandEdited) return null;
  if (amount === 0) return null;
  const payee = payeeName.trim();
  const normPayee = normalizePayeeName(payee);
  if (!normPayee || isTransferPayeeName(payee)) return null;
  if (!categoryAllowedForAmount(categoryName, amount)) return null;

  const sign: CategoryRuleSign = amount < 0 ? 'outflow' : 'inflow';
  return { payee, sign, categoryName, normPayee };
}

function showCategoryRuleOfferToast(offer: {
  payee: string;
  sign: CategoryRuleSign;
  categoryName: string;
}): void {
  const { payee, sign, categoryName } = offer;
  toast(`Always categorise ${payee} as ${categoryName}`, {
    action: {
      label: 'Always',
      onClick: () => {
        void saveCategoryRule({ payee, sign, categoryName });
      },
    },
  });
}

export function offerCategoryRule(input: CategoryRuleOfferInput): void {
  const offer = prepareCategoryRuleOffer(input);
  if (offer) showCategoryRuleOfferToast(offer);
}

/**
 * Offer once per distinct eligible `(normalizedPayee, sign)` — used by the bulk
 * "Set category" action so selecting multiple rows for the same merchant shows one toast.
 */
export function offerCategoryRules(inputs: readonly CategoryRuleOfferInput[]): void {
  const seen = new Set<string>();
  for (const input of inputs) {
    const offer = prepareCategoryRuleOffer(input);
    if (!offer) continue;
    const key = `${offer.normPayee}:${offer.sign}`;
    if (seen.has(key)) continue;
    seen.add(key);
    showCategoryRuleOfferToast(offer);
  }
}

/**
 * Build a {@link CategoryRuleOfferInput} from a row's pre-pick state and the category
 * update that was saved, or `null` when the update does not set a category.
 */
export function categoryRuleOfferFromRow(params: {
  row: Pick<
    SyncSessionCandidate | SyncSessionPendingUpdate,
    'payeeName' | 'categoryId' | 'categorySuggestion' | 'provider'
  > & {
    resolvedPayeeName?: string | undefined;
    payeeAutoResolved?: boolean | undefined;
  };
  updates: RowUpdate;
  hasSplitSuggestion: boolean;
}): CategoryRuleOfferInput | null {
  const { row, updates, hasSplitSuggestion } = params;
  if (!('categoryId' in updates) || !updates.categoryId || !updates.categoryName) return null;

  const payeeName = row.payeeName;
  const payeeHandEdited =
    row.resolvedPayeeName !== undefined
      ? normalizePayeeName(payeeName) !== normalizePayeeName(row.resolvedPayeeName)
      : row.payeeAutoResolved === false &&
        normalizePayeeName(payeeName) !== normalizePayeeName(row.provider.description);

  return {
    previousCategoryId: row.categoryId,
    previousSuggestionSource: row.categorySuggestion?.source ?? null,
    previousSuggestionRuleKind: row.categorySuggestion?.ruleKind,
    hasSplitSuggestion,
    payeeHandEdited,
    categoryId: updates.categoryId,
    categoryName: updates.categoryName,
    payeeName,
    amount: row.provider.amount,
  };
}

/**
 * Shared eligibility wrapper for both `TransactionRow` and `PendingUpdateRow`: captures the
 * row's pre-pick suggestion, split-suggestion, and sync-resolved-payee state before
 * `CategoryCell`'s update runs.
 */
export function offerCategoryRuleForRow(params: {
  row: Pick<
    SyncSessionCandidate | SyncSessionPendingUpdate,
    'payeeName' | 'categoryId' | 'categorySuggestion' | 'provider'
  > & {
    resolvedPayeeName?: string | undefined;
    payeeAutoResolved?: boolean | undefined;
  };
  updates: RowUpdate;
  hasSplitSuggestion: boolean;
}): void {
  const input = categoryRuleOfferFromRow(params);
  if (input) offerCategoryRule(input);
}
