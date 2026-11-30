import { describe, it, expect } from 'vitest';
import { sanitizeRowUpdate } from './sanitize-row-update';

describe('sanitizeRowUpdate', () => {
  it('accepts every RowUpdate field at its declared type', () => {
    const r = sanitizeRowUpdate({
      payeeName: 'Shop',
      categoryId: 'cat-1',
      categoryName: 'Groceries',
      categorySuggestion: null,
      memo: null,
      reviewStatus: 'approved',
      transferPayeeId: null,
      transferAccountId: null,
      transferAccountName: null,
      splitLines: [
        { lineId: 'a', amount: -1000, categoryId: 'cat-1', categoryName: 'G', memo: null },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it.each([
    ['reviewStatus outside the union', { reviewStatus: 'yolo' }, 'reviewStatus'],
    ['memo not a string', { memo: 42 }, 'memo'],
    ['transferPayeeId an object', { transferPayeeId: {} }, 'transferPayeeId'],
    ['payeeName null (not nullable)', { payeeName: null }, 'payeeName'],
    ['splitLines a string', { splitLines: 'x' }, 'splitLines'],
    ['a split line missing its amount', { splitLines: [{ lineId: 'a' }] }, 'splitLines'],
    [
      'a split line with a non-finite amount',
      {
        splitLines: [
          { lineId: 'a', amount: Infinity, categoryId: null, categoryName: null, memo: null },
        ],
      },
      'splitLines',
    ],
  ])('rejects %s', (_label, body, field) => {
    const r = sanitizeRowUpdate(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(' ')).toContain(field);
  });

  it('rejects a non-object body', () => {
    expect(sanitizeRowUpdate(null).ok).toBe(false);
    expect(sanitizeRowUpdate([]).ok).toBe(false);
    expect(sanitizeRowUpdate('x').ok).toBe(false);
  });

  it('drops unknown keys (splitSuggestion, categoryLocked, provider) silently', () => {
    const r = sanitizeRowUpdate({
      memo: 'm',
      splitSuggestion: {},
      categoryLocked: true,
      provider: {},
    });
    expect(r).toEqual({ ok: true, update: { memo: 'm' } });
  });

  it('never echoes the offending value in a problem', () => {
    const r = sanitizeRowUpdate({ reviewStatus: '<script>alert(1)</script>' });
    expect(JSON.stringify(r)).not.toContain('<script>');
  });

  it('drops an unknown key nested on a split line (rebuilds each line field-by-field)', () => {
    const r = sanitizeRowUpdate({
      splitLines: [
        {
          lineId: 'a',
          amount: -1000,
          categoryId: 'cat-1',
          categoryName: 'G',
          memo: null,
          evil: 'leak-me',
        },
      ],
    });
    expect(r).toEqual({
      ok: true,
      update: {
        splitLines: [
          { lineId: 'a', amount: -1000, categoryId: 'cat-1', categoryName: 'G', memo: null },
        ],
      },
    });
  });
});

describe("sanitizeRowUpdate — an agent's proposal marker (DECISIONS #131)", () => {
  it('keeps exactly its reason and confidence, dropping any other key on it', () => {
    const r = sanitizeRowUpdate({
      memo: 'weekly shop',
      agentProposal: { reason: 'Usual memo', confidence: 'medium', approve: true },
    });
    expect(r).toEqual({
      ok: true,
      update: {
        memo: 'weekly shop',
        agentProposal: { reason: 'Usual memo', confidence: 'medium' },
      },
    });
  });

  it.each([
    ['not an object', 'agent', 'agentProposal: expected an object'],
    ['no reason', { confidence: 'low' }, 'agentProposal.reason: expected a non-empty string'],
    ['a blank reason', { reason: '  ', confidence: 'low' }, 'agentProposal.reason'],
    ['a reason over the limit', { reason: 'x'.repeat(501), confidence: 'low' }, 'at most 500'],
    ['high confidence', { reason: 'sure', confidence: 'high' }, 'expected one of medium, low'],
    ['no confidence', { reason: 'sure' }, 'agentProposal.confidence'],
  ])('rejects %s', (_label, agentProposal, problem) => {
    const r = sanitizeRowUpdate({ memo: 'm', agentProposal });
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.problems.join(' | ')).toContain(problem);
  });
});

describe('sanitizeRowUpdate — the agent revision an approval carries (DECISIONS #131)', () => {
  it.each([0, 1, 42])('keeps the whole number %d', (agentRevision) => {
    expect(sanitizeRowUpdate({ reviewStatus: 'approved', agentRevision })).toEqual({
      ok: true,
      update: { reviewStatus: 'approved', agentRevision },
    });
  });

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['text', '1'],
    ['null', null],
  ])('rejects a %s revision, naming the field', (_label, agentRevision) => {
    expect(sanitizeRowUpdate({ reviewStatus: 'approved', agentRevision })).toEqual({
      ok: false,
      problems: ['agentRevision: expected a whole number, 0 or more'],
    });
  });
});
