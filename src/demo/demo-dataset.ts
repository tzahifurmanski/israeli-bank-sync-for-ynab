/**
 * demo-dataset.ts — THE demo's data, in one place (DECISIONS #129).
 *
 * EVERYTHING HERE IS INVENTED. The household is the project's documented pseudonyms (Alex and
 * Sam, DECISIONS #92), card numbers are only 7101–7109, merchants are generic or made up and
 * spread over unrelated cities, and every amount and reference number is made up. Dates are
 * days before "today" (`daysAgo`), turned into calendar days when the demo starts, so the demo
 * never looks stale. Nothing here is read by a real run.
 *
 * It holds both sides of a sync:
 *   - the budget the stand-in YNAB starts with: accounts, categories (with a hidden and a deleted
 *     one, which must never be offered), payees and transactions: older categorised history the
 *     suggestions learn from, two splits, two transactions still pending, and one the owner
 *     already entered;
 *   - what each demo bank login returns (`DEMO_BANK_ROWS`), per card;
 *   - the live config files the launcher writes into the demo's root: accounts, provider rules,
 *     category rules and two learned payee aliases. They go through the app's normal loaders.
 *
 * Each bank row is engineered to show one thing in review. `src/demo/demo-dataset.test.ts` runs
 * the real sync pipeline over this file and checks every row type below lands as designed, on
 * the written session, so a change here that breaks a demonstration fails a test.
 *
 * TO EXTEND IT: add a row to `DEMO_BANK_ROWS` (a `daysAgo` inside the last 25 days keeps it in a
 * one-month sync; a unique `identifier` keeps its import id unique), and if it needs history,
 * add YNAB rows in `DEMO_YNAB_TRANSACTIONS` at least 35 days back so they are never matched
 * against it. A new account needs an entry in `DEMO_ACCOUNTS` (a new login also needs one in
 * `DEMO_LOGINS`, `src/sync/demo-mode.ts`). Then add a case to the dataset test.
 */
import type { AccountType } from '../ynab/types.js';
import type { DemoProvider } from '../sync/demo-mode.js';
import type { ProviderRules } from '../sync/provider-rules.js';

/** The budget name the dashboard shows. */
export const DEMO_BUDGET_NAME = 'Demo household (invented data)';

export interface DemoAccount {
  /** A stable key the rows below refer to. */
  key: DemoAccountKey;
  /** A UUID, as `config/accounts.json` requires. Invented. */
  id: string;
  /** The YNAB account name. Provider-rule targets name it byte-exactly. */
  name: string;
  type: AccountType;
  closed?: boolean;
  /** Present for an account the demo syncs. */
  sync?: {
    provider: DemoProvider;
    itemName: string;
    /** The account number its login returns. A card's is its last 4 digits, which
     *  `config/accounts.json` picks the card by; the bank account has no digits at all. */
    accountNumber: string;
    owner: string;
    kind: 'bank' | 'card';
  };
}

export type DemoAccountKey =
  | 'checking'
  | 'cal7101'
  | 'cal7102'
  | 'max7103'
  | 'max7104'
  | 'amex7105'
  | 'cal7106'
  | 'amex7107'
  | 'savings'
  | 'cash'
  | 'oldCard';

const uuid = (n: number): string => `de300000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const DEMO_ACCOUNTS: readonly DemoAccount[] = [
  {
    key: 'checking',
    id: uuid(1),
    name: 'Checking (OZ)',
    type: 'checking',
    sync: {
      provider: 'oneZero',
      itemName: 'Demo-OneZero',
      accountNumber: 'DEMO-CHECKING',
      owner: 'Shared',
      kind: 'bank',
    },
  },
  {
    key: 'cal7101',
    id: uuid(2),
    name: 'Visa Cal - 7101 (Alex)',
    type: 'creditCard',
    sync: {
      provider: 'visaCal',
      itemName: 'Demo-VisaCal',
      accountNumber: '7101',
      owner: 'Alex',
      kind: 'card',
    },
  },
  {
    key: 'cal7102',
    id: uuid(3),
    name: 'Visa Cal - 7102 (Sam)',
    type: 'creditCard',
    sync: {
      provider: 'visaCal',
      itemName: 'Demo-VisaCal',
      accountNumber: '7102',
      owner: 'Sam',
      kind: 'card',
    },
  },
  {
    key: 'max7103',
    id: uuid(4),
    name: 'Max - 7103 (Alex)',
    type: 'creditCard',
    sync: {
      provider: 'max',
      itemName: 'Demo-Max-Alex',
      accountNumber: '7103',
      owner: 'Alex',
      kind: 'card',
    },
  },
  {
    key: 'max7104',
    id: uuid(5),
    name: 'Max - 7104 (Sam)',
    type: 'creditCard',
    sync: {
      provider: 'max',
      itemName: 'Demo-Max-Sam',
      accountNumber: '7104',
      owner: 'Sam',
      kind: 'card',
    },
  },
  // Amex is on Isracard's platform, so it shares Isracard's bank lane (DECISIONS #102). It opens
  // a visible browser on a real sync; the demo bank needs none.
  {
    key: 'amex7105',
    id: uuid(9),
    name: 'Amex - 7105 (Sam)',
    type: 'creditCard',
    sync: {
      provider: 'amex',
      itemName: 'Demo-Amex',
      accountNumber: '7105',
      owner: 'Sam',
      kind: 'card',
    },
  },
  // Two cards reconciled by their bill (decision 0163), each on a login the demo already has.
  // Every row they show is already in the budget, so a sync reviews nothing for them.
  {
    key: 'cal7106',
    id: uuid(10),
    name: 'Visa Cal - 7106 (Alex)',
    type: 'creditCard',
    sync: {
      provider: 'visaCal',
      itemName: 'Demo-VisaCal',
      accountNumber: '7106',
      owner: 'Alex',
      kind: 'card',
    },
  },
  {
    key: 'amex7107',
    id: uuid(11),
    name: 'Amex - 7107 (Sam)',
    type: 'creditCard',
    sync: {
      provider: 'amex',
      itemName: 'Demo-Amex',
      accountNumber: '7107',
      owner: 'Sam',
      kind: 'card',
    },
  },
  { key: 'savings', id: uuid(6), name: 'Savings (OZ)', type: 'savings' },
  { key: 'cash', id: uuid(7), name: 'Cash', type: 'cash' },
  // Closed: never a transfer target, never offered.
  { key: 'oldCard', id: uuid(8), name: 'Old Card - 7109', type: 'creditCard', closed: true },
];

export interface DemoCategory {
  id: string;
  name: string;
  hidden?: boolean;
  deleted?: boolean;
}

export interface DemoCategoryGroup {
  id: string;
  name: string;
  hidden?: boolean;
  categories: DemoCategory[];
}

export const DEMO_CATEGORY_GROUPS: readonly DemoCategoryGroup[] = [
  {
    id: 'grp-internal',
    name: 'Internal Master Category',
    categories: [
      { id: 'cat-rta', name: 'Inflow: Ready to Assign' },
      { id: 'cat-uncategorized', name: 'Uncategorized' },
    ],
  },
  {
    id: 'grp-everyday',
    name: 'Everyday',
    categories: [
      { id: 'cat-groceries', name: '🛒 Groceries' },
      { id: 'cat-dining', name: '🍕 Dining Out' },
      { id: 'cat-fuel', name: '🚗 Fuel' },
      { id: 'cat-household', name: '🧴 Household' },
      { id: 'cat-pharmacy', name: '💊 Pharmacy' },
    ],
  },
  {
    id: 'grp-bills',
    name: 'Bills',
    categories: [
      { id: 'cat-electricity', name: '⚡ Electricity' },
      { id: 'cat-phone', name: '📱 Phone' },
      { id: 'cat-internet', name: '📡 Internet' },
      // Deleted in YNAB: never offered.
      { id: 'cat-retired', name: 'Retired Bill', deleted: true },
    ],
  },
  {
    id: 'grp-lifestyle',
    name: 'Lifestyle',
    categories: [
      { id: 'cat-clothing', name: '👕 Clothing / Shoes' },
      { id: 'cat-gifts', name: '🎁 Gifts' },
      { id: 'cat-kids', name: '🎲 Kids & Toys' },
      { id: 'cat-fun', name: '🎬 Entertainment' },
      // Hidden in YNAB: never offered.
      { id: 'cat-old-subscriptions', name: '📼 Old Subscriptions', hidden: true },
    ],
  },
  {
    id: 'grp-transport',
    name: 'Getting Around',
    categories: [
      { id: 'cat-transit', name: '🚌 Public Transport' },
      { id: 'cat-parking', name: '🅿️ Parking' },
    ],
  },
  {
    id: 'grp-archive',
    name: 'Archive',
    hidden: true,
    categories: [{ id: 'cat-archived', name: '🗄 Archived' }],
  },
];

/** The YNAB payees the budget already has (transfer payees are derived from the accounts). */
export const DEMO_PAYEES: readonly string[] = [
  'סופר השכונה',
  'Harbor Pizza',
  'תחנת דלק הצפון',
  'בית מרקחת הגליל',
  'מגה בית',
  'Electric Co',
  'CellNet',
  'FiberLink',
  'מעסיק',
  'אופנת הים',
  'חנות המתנות',
];

/** One YNAB transaction the stand-in starts with. Amounts in shekels (negative = outflow). */
export interface DemoYnabTransaction {
  id: string;
  account: DemoAccountKey;
  daysAgo: number;
  amount: number;
  payee: string;
  /** A category id from `DEMO_CATEGORY_GROUPS`; omitted on a split. */
  categoryId?: string;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  memo?: string;
  /** A split's lines (amounts sum to `amount`). */
  splits?: Array<{ amount: number; categoryId: string }>;
  /** A transfer: the account on its other side. */
  transferTo?: DemoAccountKey;
}

/**
 * Categorised history, 35+ days back so no tier ever matches it against a bank row. It is
 * `reconciled`, as locked history is in a real budget: a balance check never lists it and starts
 * its window after it.
 */
const history = (
  id: string,
  account: DemoAccountKey,
  daysAgo: number,
  amount: number,
  payee: string,
  categoryId: string
): DemoYnabTransaction => ({
  id,
  account,
  daysAgo,
  amount,
  payee,
  categoryId,
  cleared: 'reconciled',
});

/**
 * The two bill-basis cards (decision 0163). Everything is relative to "today": a bill's
 * `billingDay` is its charge date in days from today (negative: already charged), a row's
 * `billingDay` the bill it is on, and `daysAgo` its purchase date.
 *
 *   - 7106 (Visa Cal): its upcoming bill, 10 days away, is the sum of its three rows. It
 *     matches once the bank's payment of the earlier bill, uncleared on the card's side, is
 *     cleared by hand.
 *   - 7107 (Amex): the bill charged 8 days ago is the sum of its two rows and matches; the
 *     upcoming one (22 days away) lists 95.00 where YNAB holds 100.00 on it, so it is off. The
 *     bank paid the charged bill the next day: a cleared transfer from checking sits between
 *     the two bills, and counts as that payment for the upcoming one.
 *
 * Every row is already cleared in the budget (same date and amount), so a sync matches it and
 * reviews nothing. No two rows of one card share an amount, and the only transfer is one day
 * from its payment date, which is more than 3 days from every other billing date.
 */
export const DEMO_BILL_CARDS = {
  cal7106: {
    bills: [{ billingDay: 10, shekel: 255.25 }],
    rows: [
      // On the bill charged 14 days ago, which the bank paid: the payment below is still
      // uncleared on the card's side.
      { id: 'bill-cal-0', daysAgo: 25, amount: -50, payee: 'Harbor Pizza', billingDay: -14 },
      { id: 'bill-cal-1', daysAgo: 12, amount: -150, payee: 'Harbor Pizza', billingDay: 10 },
      { id: 'bill-cal-2', daysAgo: 6, amount: -75.25, payee: 'סופר השכונה', billingDay: 10 },
      { id: 'bill-cal-3', daysAgo: 2, amount: -30, payee: 'תחנת דלק הצפון', billingDay: 10 },
    ],
    /** Checking paid the earlier bill; the card's side is created `uncleared`, so it is cleared by hand. */
    payment: { id: 'bill-cal-payment', daysAgo: 13, amount: 50 },
  },
  amex7107: {
    bills: [
      { billingDay: -8, shekel: 200.5 },
      { billingDay: 22, shekel: 95 },
    ],
    rows: [
      { id: 'bill-amex-1', daysAgo: 24, amount: -120, payee: 'חנות המתנות', billingDay: -8 },
      { id: 'bill-amex-2', daysAgo: 18, amount: -80.5, payee: 'Harbor Pizza', billingDay: -8 },
      { id: 'bill-amex-3', daysAgo: 5, amount: -60, payee: 'סופר השכונה', billingDay: 22 },
      { id: 'bill-amex-4', daysAgo: 3, amount: -40, payee: 'תחנת דלק הצפון', billingDay: 22 },
    ],
    /** Checking paid the charged bill (the transfer is on the card's side, an inflow). */
    payment: { id: 'bill-amex-payment', daysAgo: 7, amount: 200.5 },
  },
} as const;

/** The bill cards' YNAB rows: each purchase cleared, and the Amex payment as a cleared transfer. */
function billCardTransactions(): DemoYnabTransaction[] {
  const cleared = (
    account: DemoAccountKey,
    row: { id: string; daysAgo: number; amount: number; payee: string }
  ): DemoYnabTransaction => ({
    id: row.id,
    account,
    daysAgo: row.daysAgo,
    amount: row.amount,
    payee: row.payee,
    cleared: 'cleared',
  });
  const payment = DEMO_BILL_CARDS.amex7107.payment;
  const calPayment = DEMO_BILL_CARDS.cal7106.payment;
  return [
    ...DEMO_BILL_CARDS.cal7106.rows.map((r) => cleared('cal7106', r)),
    ...DEMO_BILL_CARDS.amex7107.rows.map((r) => cleared('amex7107', r)),
    {
      id: payment.id,
      account: 'amex7107',
      daysAgo: payment.daysAgo,
      amount: payment.amount,
      payee: 'Transfer : Checking (OZ)',
      cleared: 'cleared',
      transferTo: 'checking',
    },
    {
      id: calPayment.id,
      account: 'cal7106',
      daysAgo: calPayment.daysAgo,
      amount: calPayment.amount,
      payee: 'Transfer : Checking (OZ)',
      cleared: 'uncleared',
      transferTo: 'checking',
    },
  ];
}

export const DEMO_YNAB_TRANSACTIONS: readonly DemoYnabTransaction[] = [
  history('h-grocery-1', 'cal7101', 45, -312.4, 'סופר השכונה', 'cat-groceries'),
  history('h-grocery-2', 'cal7101', 60, -198.7, 'סופר השכונה', 'cat-groceries'),
  history('h-grocery-3', 'cal7102', 75, -254.1, 'סופר השכונה', 'cat-groceries'),
  history('h-pizza-1', 'max7103', 50, -89, 'Harbor Pizza', 'cat-dining'),
  history('h-pizza-2', 'max7103', 80, -112, 'Harbor Pizza', 'cat-dining'),
  history('h-fuel-1', 'cal7102', 48, -250, 'תחנת דלק הצפון', 'cat-fuel'),
  history('h-fuel-2', 'cal7102', 70, -275.4, 'תחנת דלק הצפון', 'cat-fuel'),
  history('h-pharmacy-1', 'max7104', 55, -64.9, 'בית מרקחת הגליל', 'cat-pharmacy'),
  history('h-power-1', 'checking', 40, -295.3, 'Electric Co', 'cat-electricity'),
  history('h-power-2', 'checking', 70, -340.1, 'Electric Co', 'cat-electricity'),
  history('h-phone-1', 'checking', 42, -59.9, 'CellNet', 'cat-phone'),
  history('h-net-1', 'checking', 44, -99.9, 'FiberLink', 'cat-internet'),
  history('h-net-2', 'checking', 74, -99.9, 'FiberLink', 'cat-internet'),
  // Salary is income: Ready to Assign, and only ever on money coming in.
  history('h-salary-1', 'checking', 38, 14250, 'מעסיק', 'cat-rta'),
  history('h-salary-2', 'checking', 68, 14250, 'מעסיק', 'cat-rta'),
  history('h-clothing-1', 'max7103', 58, -219.9, 'אופנת הים', 'cat-clothing'),
  history('h-clothing-2', 'max7103', 88, -149.9, 'אופנת הים', 'cat-clothing'),
  history('h-gifts-1', 'amex7105', 47, -189, 'חנות המתנות', 'cat-gifts'),
  history('h-gifts-2', 'amex7105', 79, -99.9, 'חנות המתנות', 'cat-gifts'),
  // The home store is usually split between household goods and groceries.
  {
    id: 'h-split-1',
    account: 'cal7101',
    daysAgo: 52,
    amount: -480,
    payee: 'מגה בית',
    cleared: 'reconciled',
    splits: [
      { amount: -300, categoryId: 'cat-household' },
      { amount: -180, categoryId: 'cat-groceries' },
    ],
  },
  {
    id: 'h-split-2',
    account: 'cal7101',
    daysAgo: 82,
    amount: -350,
    payee: 'מגה בית',
    cleared: 'reconciled',
    splits: [
      { amount: -200, categoryId: 'cat-household' },
      { amount: -150, categoryId: 'cat-groceries' },
    ],
  },
  // Entered by hand and still pending (uncleared, no import id): the bank rows update them.
  {
    id: 'pending-power',
    account: 'checking',
    daysAgo: 9,
    amount: -310,
    payee: 'Electric Co',
    categoryId: 'cat-electricity',
    cleared: 'uncleared',
    memo: 'estimate',
  },
  {
    id: 'pending-pharmacy',
    account: 'max7104',
    daysAgo: 6,
    amount: -45.9,
    payee: 'בית מרקחת הגליל',
    categoryId: 'cat-pharmacy',
    cleared: 'uncleared',
  },
  // Already entered and cleared: the bank row matches it and never reaches review.
  {
    id: 'entered-phone',
    account: 'checking',
    daysAgo: 12,
    amount: -59.9,
    payee: 'CellNet',
    categoryId: 'cat-phone',
    cleared: 'cleared',
  },
  ...billCardTransactions(),
];

/**
 * The one card whose YNAB cleared balance the check shows as off. The stand-in holds one cleared row on it that its bank never
 * lists, so "Cleared in YNAB, not at the bank" has something to show. A Max card, not an Amex one: an
 * Amex or Isracard check is judged by the card's bill, which the demo bank does not report, so it
 * could not show it.
 */
export const DEMO_RECONCILE_OFF_ACCOUNT: DemoAccountKey = 'max7103';

/** The extra cleared row on that card: recent, small, and no bank row's date or amount. */
export const DEMO_RECONCILE_EXTRA_ROW: DemoYnabTransaction = {
  id: 'extra-cleared',
  account: DEMO_RECONCILE_OFF_ACCOUNT,
  daysAgo: 4,
  amount: -23.5,
  payee: 'Harbor Pizza',
  categoryId: 'cat-dining',
  cleared: 'cleared',
};

/** Its amount in milliunits: how far off the card's balance is. */
export const DEMO_RECONCILE_EXTRA_MILLI = Math.round(DEMO_RECONCILE_EXTRA_ROW.amount * 1000);

/** What a bank row is engineered to show; the dataset test asserts each on a written session. */
export type DemoRowKind =
  | 'income'
  | 'pending-update-amount'
  | 'already-in-ynab'
  | 'transfer'
  | 'card-payment'
  | 'income-only-blocked'
  | 'history'
  | 'location-suffix'
  | 'split-suggestion'
  | 'learned-alias'
  | 'category-rule'
  | 'refund'
  | 'skipped'
  | 'uncategorized'
  | 'pending-update-date';

/** One bank row. `amount` in shekels; `identifier` an invented bank reference. */
export interface DemoBankRow {
  daysAgo: number;
  amount: number;
  description: string;
  identifier: string;
  memo?: string;
  /** A bill-basis card's row: the bill it is on, in days from today (its `processedDate`). */
  billingDay?: number;
  shows: DemoRowKind;
}

/** What each synced account's bank returns, by account. */
export const DEMO_BANK_ROWS: Readonly<Record<string, readonly DemoBankRow[]>> = {
  checking: [
    {
      daysAgo: 3,
      amount: 14250,
      description: 'משכורת - מעסיק',
      identifier: '710001',
      shows: 'income',
    },
    {
      daysAgo: 8,
      amount: -312.45,
      description: 'Electric Co',
      identifier: '710002',
      shows: 'pending-update-amount',
    },
    {
      daysAgo: 12,
      amount: -59.9,
      description: 'CellNet',
      identifier: '710003',
      shows: 'already-in-ynab',
    },
    {
      daysAgo: 5,
      amount: -2000,
      description: 'העברה לחיסכון',
      identifier: '710004',
      shows: 'transfer',
    },
    {
      daysAgo: 2,
      amount: -1284.3,
      description: 'חיוב כרטיס ויזה כאל',
      identifier: '710005',
      shows: 'card-payment',
    },
    {
      daysAgo: 15,
      amount: -500,
      description: 'מעסיק - החזר מקדמה',
      identifier: '710006',
      shows: 'income-only-blocked',
    },
    {
      daysAgo: 14,
      amount: -99.9,
      description: 'FiberLink',
      identifier: '710007',
      shows: 'history',
    },
  ],
  cal7101: [
    {
      daysAgo: 4,
      amount: -287.6,
      description: 'סופר השכונה באר שבע',
      identifier: '710101',
      shows: 'location-suffix',
    },
    {
      daysAgo: 11,
      amount: -142.3,
      description: 'סופר השכונה חולון',
      identifier: '710102',
      shows: 'location-suffix',
    },
    {
      daysAgo: 7,
      amount: -480,
      description: 'מגה בית אילת',
      identifier: '710103',
      shows: 'split-suggestion',
    },
    {
      daysAgo: 9,
      amount: -96,
      description: 'ח.ל.ב שירותי מזון בע"מ',
      identifier: '710104',
      shows: 'learned-alias',
    },
  ],
  cal7102: [
    {
      daysAgo: 6,
      amount: -261.8,
      description: 'תחנת דלק הצפון עפולה',
      identifier: '710201',
      shows: 'location-suffix',
    },
    {
      daysAgo: 10,
      amount: -24,
      description: 'חניון העירייה רמלה',
      identifier: '710202',
      shows: 'category-rule',
    },
    {
      daysAgo: 13,
      amount: -50,
      description: 'רב-קו טעינה',
      identifier: '710203',
      shows: 'category-rule',
    },
    {
      daysAgo: 17,
      amount: -63.2,
      description: 'NEIGHBORHOOD MKT 0042',
      identifier: '710204',
      shows: 'learned-alias',
    },
  ],
  max7103: [
    {
      daysAgo: 3,
      amount: 149.9,
      description: 'אופנת הים זיכוי',
      identifier: '710301',
      shows: 'refund',
    },
    {
      daysAgo: 8,
      amount: -104,
      description: 'Harbor Pizza',
      identifier: '710302',
      shows: 'history',
    },
    { daysAgo: 1, amount: 0, description: 'דמי כרטיס', identifier: '710303', shows: 'skipped' },
  ],
  max7104: [
    {
      daysAgo: 6,
      amount: -79.9,
      description: 'צעצועי ירח קריית שמונה',
      identifier: '710401',
      shows: 'uncategorized',
    },
    {
      daysAgo: 12,
      amount: -45,
      description: 'צעצועי ירח קריית שמונה',
      identifier: '710402',
      shows: 'uncategorized',
    },
    {
      daysAgo: 5,
      amount: -45.9,
      description: 'בית מרקחת הגליל נהריה',
      identifier: '710403',
      shows: 'pending-update-date',
    },
    {
      daysAgo: 16,
      amount: -88,
      description: 'קולנוע הכוכבים',
      identifier: '710404',
      shows: 'category-rule',
    },
  ],
  amex7105: [
    {
      daysAgo: 7,
      amount: -129.9,
      description: 'חנות המתנות',
      identifier: '710501',
      shows: 'history',
    },
    {
      daysAgo: 18,
      amount: -32,
      description: 'חניון הנמל',
      identifier: '710502',
      shows: 'category-rule',
    },
  ],
  cal7106: DEMO_BILL_CARDS.cal7106.rows.map((r, i) => billBankRow(r, `71060${i + 1}`)),
  amex7107: DEMO_BILL_CARDS.amex7107.rows.map((r, i) => billBankRow(r, `71070${i + 1}`)),
};

/** A bill card's bank row: the same date and amount YNAB already holds, on its bill. */
function billBankRow(
  r: { daysAgo: number; amount: number; payee: string; billingDay: number },
  identifier: string
): DemoBankRow {
  return {
    daysAgo: r.daysAgo,
    amount: r.amount,
    description: r.payee,
    identifier,
    billingDay: r.billingDay,
    shows: 'already-in-ynab',
  };
}

/** The bills each bill-basis card's bank reports, as `{ billingDay, shekel }`. */
export const DEMO_BANK_BILLS: Readonly<
  Record<string, ReadonlyArray<{ billingDay: number; shekel: number }>>
> = {
  cal7106: DEMO_BILL_CARDS.cal7106.bills,
  amex7107: DEMO_BILL_CARDS.amex7107.bills,
};

/**
 * The balance a demo account's bank reports, in shekels: the cleared and reconciled rows YNAB starts with
 * (without the extra one the bank never lists) plus every bank row YNAB did not already hold,
 * so it equals YNAB's cleared balance once every demo row is imported. A pending row is not
 * cleared until the bank row updates it, and that row is then counted at the bank's amount.
 */
export function demoAccountBalance(key: DemoAccountKey): number {
  const milli = (amount: number): number => Math.round(amount * 1000);
  const held = DEMO_YNAB_TRANSACTIONS.filter((t) => t.account === key && t.cleared !== 'uncleared');
  const imported = (DEMO_BANK_ROWS[key] ?? []).filter((r) => r.shows !== 'already-in-ynab');
  const total =
    held.reduce((sum, t) => sum + milli(t.amount), 0) +
    imported.reduce((sum, r) => sum + milli(r.amount), 0);
  return total / 1000;
}

/** `config/provider-rules.json`: a transfer to savings, a card payment, and the card fee skip. */
export const DEMO_PROVIDER_RULES = {
  providers: {
    oneZero: {
      transferRules: [
        {
          descriptionPattern: '^העברה לחיסכון$',
          direction: 'outflow',
          targetAccount: 'Savings (OZ)',
          note: 'demo: money moved to savings is a transfer, not spending',
        },
      ],
      cardTransferRules: [
        {
          descriptionPattern: 'ויזה כאל',
          targetAccount: 'Visa Cal - 7101 (Alex)',
          note: 'demo: the monthly card bill is paid from checking',
        },
      ],
    },
    max: {
      skipRules: [{ zeroAmountOnly: true, reason: 'Card fee - zero amount' }],
    },
  },
} satisfies ProviderRules;

/** `config/category-rules.json`: conventions for merchants with no history. */
export const DEMO_CATEGORY_RULES = {
  rules: [
    { pattern: 'חניון|חנייה', categoryName: '🅿️ Parking', note: 'demo: parking' },
    { pattern: 'רב-?קו', categoryName: '🚌 Public Transport', note: 'demo: bus card top-up' },
    { pattern: 'קולנוע', categoryName: '🎬 Entertainment', note: 'demo: cinema' },
  ],
};

/** `config/payee-aliases.json`: two renames the owner made in an earlier review. */
export const DEMO_PAYEE_ALIASES: Readonly<Record<string, string>> = {
  'ח.ל.ב שירותי מזון בע"מ': 'Harbor Pizza',
  'NEIGHBORHOOD MKT 0042': 'סופר השכונה',
};
