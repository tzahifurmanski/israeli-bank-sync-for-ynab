import { describe, expect, it } from 'vitest';
import { candidateRow } from '@sync/test-support';
import { buildCreates } from './create-rows';

describe('buildCreates', () => {
  it('codes a row it cannot build, and passes on nothing thrown, whose text names the row', () => {
    // The approval gate refuses a row with no category, so only a defect brings one here.
    const row = candidateRow({ rowId: 'new-1', categoryId: null, payeeName: 'Zebra Bakery' });

    const { errors, payloads } = buildCreates(
      { regular: [row], transfers: [] },
      { ynabAccountId: 'acc-1', provider: 'hapoalim', categories: [] }
    );

    expect(payloads).toEqual([]);
    expect(errors.map(({ rowId, code }) => [rowId, code])).toEqual([
      ['new-1', 'IMPORT_ROW_UNBUILDABLE'],
    ]);
    // The answer's text may name the payee; a `cause` would carry the same text to the log.
    expect(errors[0]?.error).toContain('Zebra Bakery');
    expect(errors[0]).not.toHaveProperty('cause');
  });
});
