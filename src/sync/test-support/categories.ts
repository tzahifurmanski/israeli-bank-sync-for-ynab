import type { SyncSessionCategory } from '../types.js';

/**
 * Shared category-policy fixtures (simplify pass — this superset shape was hand-copied,
 * independently, in `matcher.test.ts`, `splits.test.ts` and `category-policy.test.ts`).
 *
 * `RTA_ID`/`RTA_NAME` are the income-only "Inflow: Ready to Assign" id/name pair used
 * throughout the income-only category-policy tests.
 */
export const RTA_ID = 'aa000008-0000-4000-8000-000000000008';
export const RTA_NAME = 'Inflow: Ready to Assign';

/**
 * Test-Data-Builder for a category snapshot (`SyncSessionCategory[]`) shaped for the
 * income-only category-policy tests: an `Internal Master Category` group holding
 * `RTA_ID`/`RTA_NAME` plus the two other unassignable internals (`Deferred Income
 * SubCategory`, `Uncategorized`), and a `Variable Expenses` group holding one ordinary
 * category (`🍎 Groceries`). Pass `extraGroups` to append additional groups without
 * duplicating this base pair.
 */
export function policyCategories(overrides?: {
  extraGroups?: SyncSessionCategory[];
}): SyncSessionCategory[] {
  return [
    {
      groupId: 'internal',
      groupName: 'Internal Master Category',
      categories: [
        { id: RTA_ID, name: RTA_NAME, fullName: `Internal Master Category / ${RTA_NAME}` },
        {
          id: 'deferred',
          name: 'Deferred Income SubCategory',
          fullName: 'Internal Master Category / Deferred Income SubCategory',
        },
        {
          id: 'uncat',
          name: 'Uncategorized',
          fullName: 'Internal Master Category / Uncategorized',
        },
      ],
    },
    {
      groupId: 'var',
      groupName: 'Variable Expenses',
      categories: [
        { id: 'groceries', name: '🍎 Groceries', fullName: 'Variable Expenses / 🍎 Groceries' },
      ],
    },
    ...(overrides?.extraGroups ?? []),
  ];
}
