/**
 * demo-ynab.ts — the budget the demo's stand-in YNAB starts with (DECISIONS #129): the YNAB side
 * of `demo-dataset.ts`, built into the shared in-memory model (`ynab-model.ts`) with its dates
 * set from "today". The launcher serves it over loopback (`ynab-stand-in.ts`); the dataset test
 * and the demo scenario use it in-process.
 */
import type { Account, Category, CategoryGroup, Payee } from '../ynab/types.js';
import { addDaysYmd } from '../sync/calendar.js';
import { toMilliunits } from '../sync/matcher.js';
import {
  DEMO_ACCOUNTS,
  DEMO_CATEGORY_GROUPS,
  DEMO_PAYEES,
  DEMO_RECONCILE_EXTRA_ROW,
  DEMO_YNAB_TRANSACTIONS,
  type DemoAccountKey,
} from './demo-dataset.js';
import { YnabModel, type YnabModelBudget } from './ynab-model.js';

/** The transfer payee of a demo account, as YNAB gives every account one. */
export const transferPayeeIdOf = (key: DemoAccountKey): string => `tp-${key}`;

/** The dataset's accounts, categories and payees in YNAB's shapes. */
export function demoBudget(): YnabModelBudget {
  const accounts: Account[] = DEMO_ACCOUNTS.map((a) => ({
    id: a.id,
    name: a.name,
    type: a.type,
    on_budget: true,
    closed: a.closed ?? false,
    balance: 0,
    cleared_balance: 0,
    uncleared_balance: 0,
    transfer_payee_id: transferPayeeIdOf(a.key),
    deleted: false,
  }));
  const categoryGroups: CategoryGroup[] = DEMO_CATEGORY_GROUPS.map((g) => ({
    id: g.id,
    name: g.name,
    hidden: g.hidden ?? false,
    deleted: false,
    categories: g.categories.map((c): Category => ({
      id: c.id,
      category_group_id: g.id,
      category_group_name: g.name,
      name: c.name,
      hidden: c.hidden ?? false,
      budgeted: 0,
      activity: 0,
      balance: 0,
      deleted: c.deleted ?? false,
    })),
  }));
  const payees: Payee[] = [
    ...DEMO_PAYEES.map((name, i) => ({
      id: `payee-${i + 1}`,
      name,
      transfer_account_id: null,
      deleted: false,
    })),
    ...accounts.map((a) => ({
      id: a.transfer_payee_id,
      name: `Transfer : ${a.name}`,
      transfer_account_id: a.id,
      deleted: false,
    })),
  ];
  return { accounts, categoryGroups, payees };
}

/** A fresh model holding the demo budget and its transactions, dated from `today` (Israel). */
export function createDemoYnabModel(today: string): YnabModel {
  const model = new YnabModel(demoBudget());
  const accountId = (key: DemoAccountKey): string => {
    const account = DEMO_ACCOUNTS.find((a) => a.key === key);
    if (!account) throw new Error(`demo dataset: unknown account "${key}"`);
    return account.id;
  };
  const categoryName = (id: string | undefined): string | null => {
    for (const group of DEMO_CATEGORY_GROUPS) {
      const found = group.categories.find((c) => c.id === id);
      if (found) return found.name;
    }
    return null;
  };
  for (const tx of [...DEMO_YNAB_TRANSACTIONS, DEMO_RECONCILE_EXTRA_ROW]) {
    model.seed({
      id: tx.id,
      account_id: accountId(tx.account),
      date: addDaysYmd(today, -tx.daysAgo),
      amount: toMilliunits(tx.amount),
      payee_name: tx.payee,
      memo: tx.memo ?? null,
      category_id: tx.categoryId ?? null,
      category_name: categoryName(tx.categoryId),
      cleared: tx.cleared,
      approved: true,
      ...(tx.transferTo !== undefined ? { transfer_account_id: accountId(tx.transferTo) } : {}),
      ...(tx.splits
        ? {
            subtransactions: tx.splits.map((line) => ({
              amount: toMilliunits(line.amount),
              category_id: line.categoryId,
            })),
          }
        : {}),
    });
  }
  return model;
}
