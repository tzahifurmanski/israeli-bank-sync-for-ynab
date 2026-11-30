import { describe, it, expect } from '@jest/globals';
import { AGENT_SOURCE, agentOwnsMemo, agentOwnsPayee } from './agent-proposal.js';
import { CATEGORY_SUGGESTION_SOURCES, AGENT_CONFIDENCE_LEVELS } from './types.js';
import { isAutoApprovable } from './matcher.js';
import { tabPredicate } from './review-merge.js';
import { candidateRow, pendingRow, policyCategories } from './test-support/index.js';

describe('agentOwnsPayee', () => {
  it("is true while the row's payee is exactly the one the agent proposed", () => {
    const row = candidateRow({
      payeeName: 'Example Market',
      agentPayee: { value: 'Example Market', reason: 'Same chain as other rows' },
    });
    expect(agentOwnsPayee(row)).toBe(true);
  });

  it('is false once a person changed the payee, even to a near-identical name', () => {
    const proposal = { value: 'Example Market', reason: 'r' };
    expect(agentOwnsPayee(candidateRow({ payeeName: 'Example Mart', agentPayee: proposal }))).toBe(
      false
    );
    expect(
      agentOwnsPayee(candidateRow({ payeeName: 'example market', agentPayee: proposal }))
    ).toBe(false);
  });

  it('is false on a row no agent proposed a payee for, on both row kinds', () => {
    expect(agentOwnsPayee(candidateRow({ payeeName: 'Shop' }))).toBe(false);
    expect(agentOwnsPayee(pendingRow({ payeeName: 'Pend' }))).toBe(false);
    expect(agentOwnsPayee({ payeeName: 'Shop', agentPayee: null })).toBe(false);
  });
});

describe('agentOwnsMemo', () => {
  it("is true while the row's memo is exactly the one the agent proposed", () => {
    const row = pendingRow({ memo: 'card 7101', agentMemo: { value: 'card 7101', reason: 'r' } });
    expect(agentOwnsMemo(row)).toBe(true);
  });

  it('is false once the memo changed or was cleared, and when no agent proposed one', () => {
    const agentMemo = { value: 'card 7101', reason: 'r' };
    expect(agentOwnsMemo(candidateRow({ memo: 'card 7102', agentMemo }))).toBe(false);
    expect(agentOwnsMemo(candidateRow({ memo: null, agentMemo }))).toBe(false);
    expect(agentOwnsMemo(candidateRow({ memo: 'card 7101' }))).toBe(false);
  });
});

describe('a row an agent touched is never trusted without a person (review blocker)', () => {
  const GROCERIES = 'Variable Expenses / 🍎 Groceries';
  const categories = policyCategories();
  const history = {
    categoryId: 'groceries',
    categoryName: GROCERIES,
    source: 'payee_history' as const,
    confidence: 'high' as const,
    reason: 'Used 9 times for this payee',
  };
  const trustedNew = candidateRow({
    payeeName: 'Example Market',
    memo: 'bank memo',
    categoryId: 'groceries',
    categoryName: GROCERIES,
    categorySuggestion: history,
  });
  const trustedPending = pendingRow({
    payeeName: 'Example Market',
    memo: 'bank memo',
    categoryId: 'groceries',
    categoryName: GROCERIES,
    categorySuggestion: history,
  });

  it('a high payee-history row nobody touched is auto-approvable and out of Needs review', () => {
    for (const row of [trustedNew, trustedPending]) {
      expect(isAutoApprovable(row, { categories })).toBe(true);
      expect(tabPredicate(row, 'needs-review')).toBe(false);
    }
  });

  it.each([
    ['payee', { payeeName: 'Other Name', agentPayee: { value: 'Other Name', reason: 'r' } }],
    ['memo', { memo: 'agent memo', agentMemo: { value: 'agent memo', reason: 'r' } }],
  ])(
    'once the agent owns its %s it is never auto-approvable and always in Needs review',
    (_label, over) => {
      for (const row of [
        { ...trustedNew, ...over },
        { ...trustedPending, ...over },
      ]) {
        expect(isAutoApprovable(row, { categories })).toBe(false);
        expect(tabPredicate(row, 'needs-review')).toBe(true);
      }
    }
  );

  it('an agent-owned category counts too, whatever confidence the suggestion claims', () => {
    const row = { ...trustedNew, categorySuggestion: { ...history, source: 'agent' as const } };
    expect(isAutoApprovable(row, { categories })).toBe(false);
    expect(tabPredicate(row, 'needs-review')).toBe(true);
  });

  it('a person who changed every agent field makes the row trusted again', () => {
    const row = {
      ...trustedNew,
      agentPayee: { value: 'Agent Name', reason: 'r' },
      agentMemo: { value: 'agent memo', reason: 'r' },
    };
    expect(isAutoApprovable(row, { categories })).toBe(true);
    expect(tabPredicate(row, 'needs-review')).toBe(false);
  });
});

describe('the agent suggestion source', () => {
  it('is a valid suggestion source, and an agent can never claim high confidence', () => {
    expect(CATEGORY_SUGGESTION_SOURCES).toContain(AGENT_SOURCE);
    expect(AGENT_CONFIDENCE_LEVELS).toEqual(['medium', 'low']);
  });
});
