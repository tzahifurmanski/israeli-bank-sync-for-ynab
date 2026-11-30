import type { YnabTransaction, YnabSubTransaction } from '../types.js';

/**
 * Test-Data-Builder for a YNAB transaction. Default shape mirrors the identical local
 * `createYnabTx` helpers that used to be copy-pasted across `matcher.test.ts` (4 of its 6
 * copies) and `session-writer.test.ts` — `cleared`/`category_id`/`category_name`/
 * `subtransactions`/`transfer_account_id` are intentionally absent by default (matching the
 * majority of the local helpers), not `undefined`-valued, so a fixture that doesn't set them
 * round-trips exactly like the pre-migration object literals did.
 */
export function ynabTx(overrides: Partial<YnabTransaction> = {}): YnabTransaction {
  return {
    id: 'ynab-abc',
    date: '2025-01-15',
    amount: -100000,
    payee_name: 'Test Store',
    memo: null,
    import_id: null,
    ...overrides,
  };
}

/**
 * Test-Data-Builder for one line of an EXISTING YNAB split (read-back shape), i.e.
 * `YnabSubTransaction`. Mirrors the identical local `sub`/`makeSub` helpers duplicated across
 * `matcher.test.ts`, `splits.test.ts` and several `web/src/components/review/*.test.tsx` files.
 * The default `id` is a fixed literal (not `Math.random()`, unlike one of the retired local
 * copies) — every call site that needed distinct ids already passed one explicitly via
 * `overrides`, and a builder's ids must stay deterministic (see module doc). Fixed default id;
 * override `id` whenever a test builds more than one (nothing checks sub-transaction id
 * uniqueness, and the existing-split panel keys on it).
 */
export function subTx(overrides: Partial<YnabSubTransaction> = {}): YnabSubTransaction {
  return {
    id: 'sub-1',
    amount: -50000,
    category_id: 'cat-a',
    category_name: 'Category A',
    memo: null,
    payee_name: null,
    transfer_account_id: null,
    ...overrides,
  };
}
