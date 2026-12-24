import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';
import { addCategoryRule } from '@/lib/category-rules-store';
import { categoryAllowedForAmount, incomeOnlyMessage } from '@sync/category-policy';
import { normalizePayeeName } from '@sync/payee-names';
import type { CategoryRuleSign } from '@sync/category-rules';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/category-rules  { payee: string, sign: 'outflow' | 'inflow', categoryName: string }
 * Adds or updates an exact-payee category rule in `config/category-rules.json` from a review
 * correction. Refuses income-only categories on outflows and never overwrites a broken rules file.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/category-rules', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      if (typeof body.payee !== 'string' || normalizePayeeName(body.payee) === '') {
        throw new ApiError(400, 'payee (non-empty string) is required');
      }
      if (body.sign !== 'outflow' && body.sign !== 'inflow') {
        throw new ApiError(400, 'sign must be "outflow" or "inflow"');
      }
      if (typeof body.categoryName !== 'string' || body.categoryName.trim() === '') {
        throw new ApiError(400, 'categoryName (non-empty string) is required');
      }

      const payee = body.payee.trim();
      const sign: CategoryRuleSign = body.sign;
      const categoryName = body.categoryName.trim();
      const signedAmount = sign === 'outflow' ? -1 : 1;

      if (!categoryAllowedForAmount(categoryName, signedAmount)) {
        throw new ApiError(
          400,
          incomeOnlyMessage(categoryName),
          { problems: [{ kind: 'disallowed_category' }] },
          { logAs: 'An income-only category was set on an expense' }
        );
      }

      await addCategoryRule({ payee, sign, categoryName });

      return NextResponse.json({
        saved: true,
        rule: { payee, sign, categoryName, source: 'review' },
      });
    } catch (error) {
      return errorResponse(error, 'Failed to save the category rule');
    }
  });
}
