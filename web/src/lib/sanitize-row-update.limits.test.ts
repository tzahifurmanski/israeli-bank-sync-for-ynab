import { describe, it, expect } from 'vitest';
import { sanitizeRowUpdate } from './sanitize-row-update';
import { sanitizeCategorySuggestion } from './row-patch';

// The numbers are written out on purpose (not imported from the module): a test that reads the
// limit from the code under test cannot notice the limit moving.

describe('sanitizeRowUpdate — reviewStatus a client may set', () => {
  it.each(['pending', 'approved', 'skipped'])('accepts %s', (reviewStatus) => {
    expect(sanitizeRowUpdate({ reviewStatus })).toEqual({ ok: true, update: { reviewStatus } });
  });

  it('rejects imported: only the import route may say a row reached YNAB', () => {
    const r = sanitizeRowUpdate({ reviewStatus: 'imported' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(' ')).toContain('reviewStatus');
  });
});

const longString = (n: number) => 'x'.repeat(n);
const line = (over: Record<string, unknown> = {}) => ({
  lineId: 'a',
  amount: -1000,
  categoryId: 'cat-1',
  categoryName: 'G',
  memo: null,
  ...over,
});
const suggestion = (over: Record<string, unknown> = {}) => ({
  categoryId: 'cat-1',
  categoryName: 'Groceries',
  source: 'payee_history',
  confidence: 'high',
  reason: 'seen before',
  ...over,
});

describe('sanitizeRowUpdate — size caps (reject, never truncate)', () => {
  it.each([
    ['payeeName', 200, (s: string) => ({ payeeName: s })],
    ['memo', 500, (s: string) => ({ memo: s })],
    ['categoryName', 200, (s: string) => ({ categoryName: s })],
    ['categoryId', 64, (s: string) => ({ categoryId: s })],
    ['transferPayeeId', 64, (s: string) => ({ transferPayeeId: s })],
    ['transferAccountId', 64, (s: string) => ({ transferAccountId: s })],
    ['transferAccountName', 200, (s: string) => ({ transferAccountName: s })],
    ['a split line lineId', 64, (s: string) => ({ splitLines: [line({ lineId: s })] })],
    ['a split line categoryId', 64, (s: string) => ({ splitLines: [line({ categoryId: s })] })],
    [
      'a split line categoryName',
      200,
      (s: string) => ({ splitLines: [line({ categoryName: s })] }),
    ],
    ['a split line memo', 500, (s: string) => ({ splitLines: [line({ memo: s })] })],
    [
      'a suggestion categoryId',
      64,
      (s: string) => ({ categorySuggestion: suggestion({ categoryId: s }) }),
    ],
    [
      'a suggestion categoryName',
      200,
      (s: string) => ({ categorySuggestion: suggestion({ categoryName: s }) }),
    ],
    [
      'a suggestion reason',
      500,
      (s: string) => ({ categorySuggestion: suggestion({ reason: s }) }),
    ],
  ])('%s: accepted at %i chars, rejected one over', (_label, limit, build) => {
    expect(sanitizeRowUpdate(build(longString(limit))).ok).toBe(true);
    const over = sanitizeRowUpdate(build(longString(limit + 1)));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(JSON.stringify(over.problems)).not.toContain(longString(10));
  });

  it('accepts 50 split lines and rejects 51', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => line({ lineId: `l${i}` }));
    expect(sanitizeRowUpdate({ splitLines: lines(50) }).ok).toBe(true);
    const over = sanitizeRowUpdate({ splitLines: lines(51) });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.problems.join(' ')).toContain('splitLines');
  });
});

describe('sanitizeCategorySuggestion — size caps (rejected as malformed, never cut short)', () => {
  it.each([
    ['categoryId', 64],
    ['categoryName', 200],
    ['reason', 500],
  ])('%s: kept at %i chars, null one over', (field, limit) => {
    const at = suggestion({ [field]: longString(limit) });
    expect(sanitizeCategorySuggestion(at)).toEqual(at);
    expect(sanitizeCategorySuggestion(suggestion({ [field]: longString(limit + 1) }))).toBeNull();
  });
});
