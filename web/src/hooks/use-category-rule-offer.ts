'use client';

import { toast } from 'sonner';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { categoryAllowedForAmount } from '@sync/category-policy';
import { isTransferPayeeName, normalizePayeeName } from '@sync/payee-names';
import type { CategoryRuleSign } from '@sync/category-rules';

export interface CategoryRuleOfferInput {
  previousCategoryId: string | null;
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
    // silent-ok: the user sees the error toast below.
    toast.error('Failed to save category rule');
  }
}

/**
 * After a person picks a category on a row that had none, or changes a suggested one,
 * offer "Always categorise <payee> as <category>". Accepting writes an exact-payee rule
 * for the same sign.
 */
export function offerCategoryRule(input: CategoryRuleOfferInput): void {
  const { previousCategoryId, categoryId, categoryName, payeeName, amount } = input;
  if (previousCategoryId !== null && categoryId === previousCategoryId) return;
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
