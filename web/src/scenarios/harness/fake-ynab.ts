/**
 * FakeYnab — the scenario suite's YNAB, used by the cross-layer scenarios in place of
 * `mcp-servers/ynab/src/ynab-client.ts`'s `YnabClient`.
 *
 * The model itself is shared product code since demo mode (DECISIONS #129): `src/demo/ynab-model.ts`,
 * which the demo also serves over loopback HTTP. This file keeps the scenario names and the
 * scenarios' own starting budget, so no scenario changed.
 */
import type {
  Account,
  AccountType,
  Category,
  CategoryGroup,
  Payee,
} from '../../../../mcp-servers/ynab/src/types.js';
import type { YnabModelBudget } from '../../../../src/demo/ynab-model';

export {
  YnabModel as FakeYnab,
  SPLIT_PSEUDO_CATEGORY_ID,
  CREATE_TIMEOUT_MESSAGE,
  type CreateFailureTiming,
  assertYnabModelTypes as assertFakeYnabTypes,
  type YnabModelBudget as FakeYnabBudget,
  type YnabModelOptions as FakeYnabOptions,
  type YnabModelCall as FakeYnabCall,
  type SeedTransactionInput,
} from '../../../../src/demo/ynab-model';

/** Fresh copies of the scenario budget every call — accounts, categories and payees exactly as
 *  documented here. */
export function makeBudget(): YnabModelBudget {
  const account = (
    id: string,
    name: string,
    transferPayeeId: string,
    type: AccountType
  ): Account => ({
    id,
    name,
    type,
    on_budget: true,
    closed: false,
    balance: 0,
    cleared_balance: 0,
    uncleared_balance: 0,
    transfer_payee_id: transferPayeeId,
    deleted: false,
    last_reconciled_at: null,
  });

  const category = (id: string, groupId: string, groupName: string, name: string): Category => ({
    id,
    category_group_id: groupId,
    category_group_name: groupName,
    name,
    hidden: false,
    budgeted: 0,
    activity: 0,
    balance: 0,
    deleted: false,
  });

  const group = (id: string, name: string, categories: Category[]): CategoryGroup => ({
    id,
    name,
    hidden: false,
    deleted: false,
    categories,
  });

  const payee = (id: string, name: string, transferAccountId: string | null = null): Payee => ({
    id,
    name,
    transfer_account_id: transferAccountId,
    deleted: false,
  });

  const accounts = [
    account('aa000001-0000-4000-8000-000000000001', 'Max - 7101 (A)', 'tp-max', 'creditCard'),
    account('aa000003-0000-4000-8000-000000000003', 'Checking - Poalim', 'tp-poalim', 'checking'),
  ];

  return {
    accounts,
    categoryGroups: [
      group('grp-everyday', 'Everyday', [
        category('cat-groceries', 'grp-everyday', 'Everyday', '🍎 Groceries'),
        category('cat-dining', 'grp-everyday', 'Everyday', 'Going out/Dining Out'),
        category('cat-pharmacy', 'grp-everyday', 'Everyday', '🩺 Medical'),
      ]),
      group('grp-bills', 'Bills', [
        category('cat-internet', 'grp-bills', 'Bills', 'Internet'),
        category('cat-phone', 'grp-bills', 'Bills', 'Phone'),
      ]),
      group('grp-internal', 'Internal Master Category', [
        category('cat-rta', 'grp-internal', 'Internal Master Category', 'Inflow: Ready to Assign'),
        category('cat-uncat', 'grp-internal', 'Internal Master Category', 'Uncategorized'),
      ]),
    ],
    payees: [
      payee('p-superpharm', 'Super-Pharm'),
      payee('p-partner', 'פרטנר'),
      // Derived from `accounts` (never hand-written) so `account.transfer_payee_id ===
      // payee.id` can't drift — see the doc comment on `resolvePayee` in src/demo/ynab-model.ts
      // invariant matters.
      ...accounts.map((a) => payee(a.transfer_payee_id, `Transfer : ${a.name}`, a.id)),
    ],
  };
}
