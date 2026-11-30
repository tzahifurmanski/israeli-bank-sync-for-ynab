import { describe, it, expect, afterEach, vi } from 'vitest';
import { getBudgetId } from './budget-id';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getBudgetId', () => {
  it('is last-used when YNAB_BUDGET_ID is unset', () => {
    vi.stubEnv('YNAB_BUDGET_ID', undefined);
    expect(getBudgetId()).toBe('last-used');
  });

  it('is last-used for an empty or whitespace-only value (never a /budgets//… path)', () => {
    vi.stubEnv('YNAB_BUDGET_ID', '');
    expect(getBudgetId()).toBe('last-used');
    vi.stubEnv('YNAB_BUDGET_ID', '   \t');
    expect(getBudgetId()).toBe('last-used');
  });

  it('returns the configured id, trimmed', () => {
    vi.stubEnv('YNAB_BUDGET_ID', '  b-123  ');
    expect(getBudgetId()).toBe('b-123');
  });

  it('reads the variable at call time', () => {
    vi.stubEnv('YNAB_BUDGET_ID', 'first');
    expect(getBudgetId()).toBe('first');
    vi.stubEnv('YNAB_BUDGET_ID', 'second');
    expect(getBudgetId()).toBe('second');
  });
});
