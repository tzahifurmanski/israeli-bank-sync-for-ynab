// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

const toastMock = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
  })
);
vi.mock('sonner', () => ({ toast: toastMock }));

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-fetch')>();
  return { ...actual, apiFetch: apiFetchMock };
});

import { offerCategoryRule, offerCategoryRuleForRow } from './use-category-rule-offer';

beforeEach(() => {
  toastMock.mockReset();
  toastMock.success.mockReset();
  toastMock.error.mockReset();
  apiFetchMock.mockReset();
});

describe('offerCategoryRule', () => {
  it('offers "Always categorise <payee> as <category>" when a row had no category', async () => {
    apiFetchMock.mockResolvedValue(new Response(JSON.stringify({ saved: true }), { status: 200 }));

    offerCategoryRule({
      previousCategoryId: null,
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });

    expect(toastMock).toHaveBeenCalledTimes(1);
    const [message, opts] = toastMock.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toBe('Always categorise Cafe Aroma as Dining Out');
    expect(opts.action.label).toBe('Always');

    opts.action.onClick();
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    expect(apiFetchMock).toHaveBeenCalledWith('/api/category-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payee: 'Cafe Aroma',
        sign: 'outflow',
        categoryName: 'Dining Out',
      }),
    });
    expect(toastMock.success).toHaveBeenCalledWith('Rule saved: Cafe Aroma → Dining Out');
  });

  it('offers when changing a suggested category to a different one', () => {
    offerCategoryRule({
      previousCategoryId: 'cat-groc',
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it('does not offer when picking the same category already on the row', () => {
    offerCategoryRule({
      previousCategoryId: 'cat-dining',
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('never offers an income-only category on an expense (AC-2)', () => {
    offerCategoryRule({
      previousCategoryId: null,
      categoryId: 'cat-rta',
      categoryName: 'Inflow: Ready to Assign',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('shows the server error naming config/category-rules.json when the rules file is broken (AC-4)', async () => {
    apiFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error:
            'config/category-rules.json is not valid JSON. Edit config/category-rules.json to fix it.',
        }),
        { status: 409 }
      )
    );

    offerCategoryRule({
      previousCategoryId: null,
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });

    const [, opts] = toastMock.mock.calls[0] as [string, { action: { onClick: () => void } }];
    opts.action.onClick();

    await vi.waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1));
    expect(toastMock.error.mock.calls[0]?.[0]).toContain('config/category-rules.json');
  });

  it('does not offer when the previous suggestion came from YNAB history or alias', () => {
    offerCategoryRule({
      previousCategoryId: 'cat-groceries',
      previousSuggestionSource: 'payee_history',
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('offers when changing a category previously suggested by a rule', () => {
    offerCategoryRule({
      previousCategoryId: 'cat-groceries',
      previousSuggestionSource: 'rule',
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).toHaveBeenCalledWith(
      'Always categorise Cafe Aroma as Dining Out',
      expect.any(Object)
    );
  });

  it('does not offer when the row carries a history split suggestion', () => {
    offerCategoryRule({
      previousCategoryId: null,
      previousSuggestionSource: null,
      hasSplitSuggestion: true,
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('does not offer when the payee was hand-edited and not yet learned', () => {
    offerCategoryRule({
      previousCategoryId: null,
      previousSuggestionSource: null,
      payeeHandEdited: true,
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Clean Cafe Name',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('does not offer when the previous suggestion came from a provider rule category directive', () => {
    offerCategoryRule({
      previousCategoryId: 'cat-rent',
      previousSuggestionSource: 'rule',
      previousSuggestionRuleKind: 'provider',
      categoryId: 'cat-dining',
      categoryName: 'Dining Out',
      payeeName: 'Cafe Aroma',
      amount: -45,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe('offerCategoryRuleForRow', () => {
  it('suppresses the offer on a pending update with a split suggestion', () => {
    offerCategoryRuleForRow({
      row: {
        payeeName: 'Super-Pharm',
        categoryId: null,
        categorySuggestion: null,
        provider: { date: '2026-05-20', amount: -50, description: 'Super-Pharm', type: 'normal' },
      },
      updates: { categoryId: 'cat-groc', categoryName: 'Groceries' },
      hasSplitSuggestion: true,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('suppresses the offer when a provider-renamed payee was edited in review (even with payeeAutoResolved true)', () => {
    offerCategoryRuleForRow({
      row: {
        payeeName: 'Payee B',
        resolvedPayeeName: 'Payee A',
        payeeAutoResolved: true,
        categoryId: null,
        categorySuggestion: null,
        provider: {
          date: '2026-05-20',
          amount: -50,
          description: 'Generic Bank Desc',
          type: 'normal',
        },
      },
      updates: { categoryId: 'cat-groc', categoryName: 'Groceries' },
      hasSplitSuggestion: false,
    });
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('offers when a payee was edited and reverted back to the sync-resolved payee', () => {
    offerCategoryRuleForRow({
      row: {
        payeeName: 'Payee A',
        resolvedPayeeName: 'Payee A',
        payeeAutoResolved: true,
        categoryId: null,
        categorySuggestion: null,
        provider: {
          date: '2026-05-20',
          amount: -50,
          description: 'Generic Bank Desc',
          type: 'normal',
        },
      },
      updates: { categoryId: 'cat-groc', categoryName: 'Groceries' },
      hasSplitSuggestion: false,
    });
    expect(toastMock).toHaveBeenCalledWith(
      'Always categorise Payee A as Groceries',
      expect.any(Object)
    );
  });
});
