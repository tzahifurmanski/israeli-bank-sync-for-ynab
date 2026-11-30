import type { SplitLine } from '../types.js';

/**
 * Test-Data-Builder for one review-row split line. Default shape mirrors the identical
 * local `line`/`makeLine` helpers duplicated across `matcher.test.ts` and several
 * `web/src/components/review/*.test.tsx` files.
 */
export function splitLine(overrides: Partial<SplitLine> = {}): SplitLine {
  return {
    lineId: 'sl-1',
    amount: -50000,
    categoryId: 'cat-a',
    categoryName: 'A',
    memo: null,
    ...overrides,
  };
}
