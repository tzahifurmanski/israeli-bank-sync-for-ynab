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
export function offerCategoryRule(input: CategoryRuleOfferInput): void {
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
  if (previousCategoryId !== null && categoryId === previousCategoryId) return;
  if (previousSuggestionSource === 'payee_history') return;
  if (previousSuggestionSource === 'rule' && previousSuggestionRuleKind === 'provider') return;
  if (hasSplitSuggestion) return;
  if (payeeHandEdited) return;
  if (amount === 0) return;
  const payee = payeeName.trim();
  if (!normalizePayeeName(payee) || isTransferPayeeName(payee)) return;
  if (!categoryAllowedForAmount(categoryName, amount)) return;

  const sign: CategoryRuleSign = amount < 0 ? 'outflow' : 'inflow';
  toast(`Always categorise ${payee} as ${categoryName}`, {
    action: {
      label: 'Always',
      onClick: () => {
        void saveCategoryRule({ payee, sign, categoryName });
      },
    },
  });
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
  const { row, updates, hasSplitSuggestion } = params;
  if (!('categoryId' in updates) || !updates.categoryId || !updates.categoryName) return;

  const payeeName = row.payeeName;
  const payeeHandEdited =
    row.resolvedPayeeName !== undefined
      ? normalizePayeeName(payeeName) !== normalizePayeeName(row.resolvedPayeeName)
      : row.payeeAutoResolved === false &&
        normalizePayeeName(payeeName) !== normalizePayeeName(row.provider.description);

  offerCategoryRule({
    previousCategoryId: row.categoryId,
    previousSuggestionSource: row.categorySuggestion?.source ?? null,
    previousSuggestionRuleKind: row.categorySuggestion?.ruleKind,
    hasSplitSuggestion,
    payeeHandEdited,
    categoryId: updates.categoryId,
    categoryName: updates.categoryName,
    payeeName,
    amount: row.provider.amount,
  });
}
