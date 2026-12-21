/**
 * YNAB API Types
 *
 * Based on YNAB API v1 specification.
 * Amounts are in "milliunits" (1000 milliunits = 1 currency unit).
 */

/** Budget summary returned by the API */
export interface Budget {
  id: string;
  name: string;
  last_modified_on: string;
  first_month: string;
  last_month: string;
  currency_format?: CurrencyFormat;
}

/** Currency format settings */
export interface CurrencyFormat {
  iso_code: string;
  example_format: string;
  decimal_digits: number;
  decimal_separator: string;
  symbol_first: boolean;
  group_separator: string;
  currency_symbol: string;
  display_symbol: boolean;
}

/** Account in a budget */
export interface Account {
  id: string;
  name: string;
  type: AccountType;
  on_budget: boolean;
  closed: boolean;
  balance: number;
  cleared_balance: number;
  uncleared_balance: number;
  transfer_payee_id: string;
  deleted: boolean;
  /** When the account was last reconciled in YNAB (ISO instant); null before the first. */
  last_reconciled_at?: string | null;
}

/** Account types supported by YNAB */
export type AccountType =
  | 'checking'
  | 'savings'
  | 'cash'
  | 'creditCard'
  | 'lineOfCredit'
  | 'otherAsset'
  | 'otherLiability'
  | 'mortgage'
  | 'autoLoan'
  | 'studentLoan'
  | 'personalLoan'
  | 'medicalDebt'
  | 'otherDebt';

/** Transaction returned by the API */
export interface Transaction {
  id: string;
  date: string;
  amount: number;
  memo: string | null;
  cleared: ClearedStatus;
  approved: boolean;
  flag_color: FlagColor | null;
  flag_name: string | null;
  account_id: string;
  account_name: string;
  payee_id: string | null;
  payee_name: string | null;
  category_id: string | null;
  category_name: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  matched_transaction_id: string | null;
  import_id: string | null;
  import_payee_name: string | null;
  import_payee_name_original: string | null;
  debt_transaction_type: DebtTransactionType | null;
  deleted: boolean;
  subtransactions: SubTransaction[];
}

/** Sub-transaction (split) */
export interface SubTransaction {
  id: string;
  transaction_id: string;
  amount: number;
  memo: string | null;
  payee_id: string | null;
  payee_name: string | null;
  category_id: string | null;
  category_name: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  deleted: boolean;
}

/** Transaction cleared status */
export type ClearedStatus = 'cleared' | 'uncleared' | 'reconciled';

/** Transaction flag colors */
export type FlagColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';

/** Debt transaction types */
export type DebtTransactionType = 'payment' | 'refund' | 'fee' | 'interest' | 'escrow' | 'charge';

/** Category in a budget */
export interface Category {
  id: string;
  category_group_id: string;
  category_group_name: string;
  name: string;
  hidden: boolean;
  budgeted: number;
  activity: number;
  balance: number;
  deleted: boolean;
}

/** Category group */
export interface CategoryGroup {
  id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  categories: Category[];
}

/** Data required to create a new transaction */
export interface SaveTransaction {
  account_id: string;
  date: string;
  amount: number;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  memo?: string | null;
  cleared?: ClearedStatus;
  approved?: boolean;
  flag_color?: FlagColor | null;
  import_id?: string | null;
  subtransactions?: SaveSubTransaction[];
}

/** Data required to create a sub-transaction */
export interface SaveSubTransaction {
  amount: number;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  memo?: string | null;
}

/** API response wrapper */
export interface ApiResponse<T> {
  data: T;
}

/** Error response from API */
export interface ApiError {
  error: {
    id: string;
    name: string;
    detail: string;
  };
}

/** Response from getBudgets */
export interface BudgetsResponse {
  budgets: Budget[];
  default_budget?: Budget;
}

/** Response from getAccounts */
export interface AccountsResponse {
  accounts: Account[];
}

/** Response from getTransactions */
export interface TransactionsResponse {
  transactions: Transaction[];
  server_knowledge: number;
}

/** Response from getCategories */
export interface CategoriesResponse {
  category_groups: CategoryGroup[];
}

/** Response from updateTransaction */
export interface SingleTransactionResponse {
  transaction: Transaction;
}

/** One row of the bulk cleared PATCH (`YnabClient.updateTransactions`): an id and its new status. */
export interface ClearedPatch {
  id: string;
  cleared: ClearedStatus;
}

/** Response from createTransactions */
export interface SaveTransactionsResponse {
  transaction_ids: string[];
  transaction?: Transaction;
  transactions?: Transaction[];
  duplicate_import_ids: string[];
}

/** Payee in a budget */
export interface Payee {
  id: string;
  name: string;
  transfer_account_id: string | null;
  deleted: boolean;
}

/** Response from getPayees */
export interface PayeesResponse {
  payees: Payee[];
}
