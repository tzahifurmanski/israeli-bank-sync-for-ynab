/**
 * ynab-model.ts — an in-memory model of the YNAB API: one budget's accounts, categories, payees
 * and transactions, with the behaviours the app depends on. Two front ends share it: the
 * cross-layer scenario suite calls it in-process (`web/src/scenarios/harness/fake-ynab.ts`), and
 * demo mode serves it over loopback HTTP (`ynab-stand-in.ts`, DECISIONS #129), so the worker and
 * the web routes reach it through the real `YnabClient`.
 *
 * Models the YNAB gotchas the routes actually depend on (see "YNAB API gotchas"
 * in docs/reference/sync-logic.md): an import_id stays reserved across a delete (never reusable), a
 * deleted transaction's single-`GET` 404s (no `deleted: true` tombstone there —
 * that only appears in the list endpoint), `updateTransaction` never touches
 * `import_id`, a split is created with no category and its date and amount
 * cannot be changed afterwards, and split-conversion has a documented pessimistic mode.
 *
 * Deliberate simplifications (see A.5 in the scenario-suite design spec) — each is a real gap
 * from the live API, accepted because nothing the scenarios or the demo show needs it:
 *   - Creating a transfer (`payee_id` resolving to a transfer payee) does NOT
 *     create the mirror row on the other account, unlike real YNAB.
 *   - `import_id` uniqueness is GLOBAL across accounts, not per-account (real
 *     YNAB scopes it per account).
 *   - The "pessimistic composite-id split conversion" (a scheduled-occurrence id
 *     silently ignoring a split-conversion PUT) only happens when
 *     `ignoreSplitOnCompositeIds` is explicitly opted into — real YNAB's
 *     behavior on such ids is unverified (see splits.ts / YNAB API Gotchas).
 *   - `createTransactions`/`updateTransaction` auto-create a payee (`p<n>`) when
 *     `payee_name` has no existing match — matches real YNAB, and scenario A
 *     relies on it (WOLT TLV/מאפה נאמן have no seeded payee).
 */
import type { YnabPort } from '../sync/sync-cli-core.js';
import type { YnabClient } from '../../mcp-servers/ynab/src/ynab-client.js';
import type {
  Account,
  CategoryGroup,
  ClearedPatch,
  ClearedStatus,
  Payee,
  SaveSubTransaction,
  SaveTransaction,
  SaveTransactionsResponse,
  SingleTransactionResponse,
  SubTransaction,
  Transaction,
  TransactionsResponse,
  CategoriesResponse,
  PayeesResponse,
  AccountsResponse,
} from '../../mcp-servers/ynab/src/types.js';

/** YNAB's "Split" pseudo-category id — deliberately absent from `getCategories`' output
 *  (see `isUnassignableCategory`/`isLockedSplit` in `src/sync/splits.ts`). */
export const SPLIT_PSEUDO_CATEGORY_ID = 'cat-split-pseudo';

/** A scheduled-occurrence composite id, e.g. `sched-1_2026-05-10`. */
const COMPOSITE_SCHEDULED_ID = /_\d{4}-\d{2}-\d{2}$/;

export interface YnabModelBudget {
  accounts: Account[];
  categoryGroups: CategoryGroup[];
  payees: Payee[];
}

export interface YnabModelOptions {
  /** When true, an `updateTransaction` carrying `subtransactions` for an id matching
   *  `COMPOSITE_SCHEDULED_ID` (a scheduled-occurrence transaction) applies ONLY
   *  `payee_name`/`memo`/`approved` — the split conversion silently does not land, so a
   *  caller reading the transaction back sees `subtransactions: []`. Models the ONE
   *  real, unverified risk the import guards against with its own read-back check
   *  (`web/src/lib/import/update-rows.ts`; see "YNAB API gotchas" in docs/reference/sync-logic.md). Other updates to such an id (date/amount
   *  included) apply normally. Defaults to false (conversion applies). */
  ignoreSplitOnCompositeIds?: boolean;
}

/** Enough of a pre-existing transaction to seed via `FakeYnab#seed` — everything else
 *  (payee_id, flags, transfer/matched ids, subtransactions) defaults sanely. */
export interface SeedTransactionInput {
  id: string;
  account_id: string;
  date: string;
  amount: number;
  payee_name?: string | null;
  memo?: string | null;
  import_id?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  cleared?: ClearedStatus;
  approved?: boolean;
  transfer_account_id?: string | null;
  /** A split: its lines, each with a category. The row itself then carries the Split
   *  pseudo-category, as YNAB reports a split in the list endpoint. */
  subtransactions?: SaveSubTransaction[];
}

export interface YnabModelCall {
  method: string;
  args: unknown[];
}

/** When the failure `YnabModel#failNextCreate` arms happens, relative to YNAB applying the batch. */
export type CreateFailureTiming = 'after-commit' | 'before-commit';

/** The real client's text for a request whose answer never arrived (`ynab-client.ts`). */
export const CREATE_TIMEOUT_MESSAGE = 'YNAB API request timed out after 30000ms';

export class YnabModel {
  private readonly accounts: Account[];
  private readonly categoryGroups: CategoryGroup[];
  private readonly payees: Payee[];
  private readonly transactions = new Map<string, Transaction>();
  private readonly reservedImportIds = new Set<string>();
  private readonly createdList: Transaction[] = [];
  private nextTxNum = 1;
  private readonly ignoredClearedIds = new Set<string>();
  private nextCreateFailure: { when: CreateFailureTiming; error: Error } | undefined;
  readonly calls: YnabModelCall[] = [];

  constructor(
    budget: YnabModelBudget,
    private readonly opts: YnabModelOptions = {}
  ) {
    // Structural clone: each user owns its own model, but `budget` may come from a
    // caller-held budget object — never share mutable state across instances.
    this.accounts = structuredClone(budget.accounts);
    this.categoryGroups = structuredClone(budget.categoryGroups);
    this.payees = structuredClone(budget.payees);
  }

  // ── Seeding and inspection (not part of YnabPort/YnabClient) ─────────────────────

  /** Seed a pre-existing YNAB transaction (history row, pending match, scheduled
   *  placeholder, …). Fills every field `SeedTransactionInput` omits with a sane default
   *  (`cleared: 'uncleared'`, `approved: true`, no subtransactions). Reserves `import_id`
   *  when present, exactly like a real create would. */
  seed(tx: SeedTransactionInput): Transaction {
    const isSplit = (tx.subtransactions?.length ?? 0) > 0;
    const full: Transaction = {
      id: tx.id,
      date: tx.date,
      amount: tx.amount,
      memo: tx.memo ?? null,
      cleared: tx.cleared ?? 'uncleared',
      approved: tx.approved ?? true,
      flag_color: null,
      flag_name: null,
      account_id: tx.account_id,
      account_name: this.accountName(tx.account_id),
      payee_id: null,
      payee_name: tx.payee_name ?? null,
      category_id: isSplit ? SPLIT_PSEUDO_CATEGORY_ID : (tx.category_id ?? null),
      category_name: isSplit
        ? this.categoryName(SPLIT_PSEUDO_CATEGORY_ID)
        : (tx.category_name ?? null),
      transfer_account_id: tx.transfer_account_id ?? null,
      transfer_transaction_id: null,
      matched_transaction_id: null,
      import_id: tx.import_id ?? null,
      import_payee_name: null,
      import_payee_name_original: null,
      debt_transaction_type: null,
      deleted: false,
      subtransactions: isSplit ? this.buildSubtransactions(tx.id, tx.subtransactions ?? []) : [],
    };
    this.transactions.set(full.id, full);
    if (full.import_id) this.reservedImportIds.add(full.import_id);
    return full;
  }

  /**
   * Model YNAB auto-matching an import to a scheduled/manual row (measured against the live
   * API): the imported row `createdId` disappears from every list (its import_id stays
   * reserved — re-importing it is a duplicate), and the visible row `intoId` keeps its OWN date,
   * gains `matched_transaction_id`, and reads cleared with no import_id.
   */
  mergeIntoScheduled(createdId: string, intoId: string): void {
    const created = this.transactions.get(createdId);
    const into = this.transactions.get(intoId);
    if (!created || !into) throw new Error(`mergeIntoScheduled: unknown id`);
    this.transactions.delete(createdId);
    this.transactions.set(intoId, {
      ...into,
      matched_transaction_id: createdId,
      import_id: null,
      cleared: 'cleared',
      category_id: into.category_id ?? created.category_id,
      category_name: into.category_name ?? created.category_name,
    });
  }

  /**
   * Make the NEXT `createTransactions` call fail with no answer, the way the real client reports a
   * request that timed out (`CREATE_TIMEOUT_MESSAGE` unless `error` is given). `'after-commit'`
   * applies the batch first and then rejects: YNAB accepted it and the response was lost.
   * `'before-commit'` rejects having applied nothing. Disarms itself after one call.
   *
   * Test-only: the scenario harness calls it on its in-process model. The demo's HTTP stand-in
   * (`ynab-stand-in.ts`) has no route that reaches it, so nothing a page or a request sends can
   * make a demo create fail.
   */
  failNextCreate(
    when: CreateFailureTiming,
    error: Error = new Error(CREATE_TIMEOUT_MESSAGE)
  ): void {
    this.nextCreateFailure = { when, error };
  }

  /**
   * Make `updateTransactions` leave these ids unchanged and out of its answer while it still
   * answers 200: how YNAB silently ignores a split or a transfer side (decision 0156).
   *
   * Test-only, like `failNextCreate`: the demo's HTTP stand-in has no route that reaches it.
   */
  ignoreClearedUpdatesFor(ids: readonly string[]): void {
    for (const id of ids) this.ignoredClearedIds.add(id);
  }

  /** The live (mutable-state-safe: shallow-cloned) row for `id`, or `undefined`. */
  byId(id: string): Transaction | undefined {
    const tx = this.transactions.get(id);
    return tx ? { ...tx } : undefined;
  }

  /** Every transaction created via `createTransactions`, in creation order, ids `t1`, `t2`, … */
  created(): Transaction[] {
    return this.createdList.map((t) => ({ ...t }));
  }

  /** Method names of `calls` other than the four read-only budget loads
   *  (`getTransactions`/`getCategories`/`getPayees`/`getAccounts`, always made once per run
   *  during `runSyncJob`'s YNAB-context setup) — the sequence a scenario cares about once it's
   *  past `sync()` and into import-time writes/reads. */
  mutatingCalls(): string[] {
    const readOnlyBudgetLoads = new Set([
      'getTransactions',
      'getCategories',
      'getPayees',
      'getAccounts',
    ]);
    return this.calls.map((c) => c.method).filter((m) => !readOnlyBudgetLoads.has(m));
  }

  private accountName(accountId: string): string {
    return this.accounts.find((a) => a.id === accountId)?.name ?? accountId;
  }

  private categoryName(categoryId: string | null): string | null {
    if (!categoryId) return null;
    if (categoryId === SPLIT_PSEUDO_CATEGORY_ID) return 'Split';
    for (const group of this.categoryGroups) {
      const found = group.categories.find((c) => c.id === categoryId);
      if (found) return found.name;
    }
    return null;
  }

  private categoryExists(categoryId: string): boolean {
    return this.categoryGroups.some((g) => g.categories.some((c) => c.id === categoryId));
  }

  /** Looking up `payeeId` here is how a transfer `payee_id` resolves to `transfer_account_id` —
   *  it depends on `makeBudget()`'s invariant that every account's `transfer_payee_id` equals
   *  the id of its own "Transfer : <account>" payee (real YNAB's own invariant). A mismatch
   *  silently falls back to `transfer_account_id: null` below. */
  private resolvePayee(
    payeeId: string | null | undefined,
    payeeName: string | null | undefined
  ): { payee_id: string | null; payee_name: string | null; transfer_account_id: string | null } {
    if (payeeId) {
      const payee = this.payees.find((p) => p.id === payeeId);
      return {
        payee_id: payeeId,
        payee_name: payee?.name ?? payeeName ?? null,
        transfer_account_id: payee?.transfer_account_id ?? null,
      };
    }
    if (payeeName) {
      const existing = this.payees.find((p) => p.name === payeeName);
      if (existing) {
        return {
          payee_id: existing.id,
          payee_name: existing.name,
          transfer_account_id: existing.transfer_account_id,
        };
      }
      const created: Payee = {
        id: `p${this.payees.length + 1}`,
        name: payeeName,
        transfer_account_id: null,
        deleted: false,
      };
      this.payees.push(created);
      return { payee_id: created.id, payee_name: created.name, transfer_account_id: null };
    }
    return { payee_id: null, payee_name: null, transfer_account_id: null };
  }

  private buildSubtransactions(txId: string, lines: SaveSubTransaction[]): SubTransaction[] {
    return lines.map((line, i) => ({
      id: `${txId}-s${i + 1}`,
      transaction_id: txId,
      amount: line.amount,
      memo: line.memo ?? null,
      payee_id: line.payee_id ?? null,
      payee_name: line.payee_name ?? null,
      category_id: line.category_id ?? null,
      category_name: this.categoryName(line.category_id ?? null),
      transfer_account_id: null,
      transfer_transaction_id: null,
      deleted: false,
    }));
  }

  // ── YnabPort / YnabClient surface ────────────────────────────────────────────────

  getAccounts(budgetId: string): Promise<AccountsResponse> {
    this.calls.push({ method: 'getAccounts', args: [budgetId] });
    return Promise.resolve({ accounts: this.accounts.map((a) => this.withBalances(a)) });
  }

  /**
   * An account with its balances read off the live rows, as YNAB reports them: `cleared_balance`
   * is the cleared and reconciled rows, `uncleared_balance` the rest, and `last_reconciled_at`
   * stays null (the model has no reconcile).
   */
  private withBalances(account: Account): Account {
    let cleared = 0;
    let uncleared = 0;
    for (const t of this.transactions.values()) {
      if (t.deleted || t.account_id !== account.id) continue;
      if (t.cleared === 'uncleared') uncleared += t.amount;
      else cleared += t.amount;
    }
    return {
      ...account,
      cleared_balance: cleared,
      uncleared_balance: uncleared,
      balance: cleared + uncleared,
      last_reconciled_at: null,
    };
  }

  getCategories(budgetId: string): Promise<CategoriesResponse> {
    this.calls.push({ method: 'getCategories', args: [budgetId] });
    return Promise.resolve({
      category_groups: this.categoryGroups.map((g) => ({ ...g, categories: [...g.categories] })),
    });
  }

  getPayees(budgetId: string): Promise<PayeesResponse> {
    this.calls.push({ method: 'getPayees', args: [budgetId] });
    return Promise.resolve({ payees: this.payees.map((p) => ({ ...p })) });
  }

  getTransactions(
    budgetId: string,
    options?: { accountId?: string; sinceDate?: string }
  ): Promise<TransactionsResponse> {
    this.calls.push({ method: 'getTransactions', args: [budgetId, options] });
    const transactions = [...this.transactions.values()].filter((t) => {
      if (t.deleted) return false;
      if (options?.accountId && t.account_id !== options.accountId) return false;
      if (options?.sinceDate && t.date < options.sinceDate) return false;
      return true;
    });
    return Promise.resolve({ transactions, server_knowledge: 0 });
  }

  getTransactionById(budgetId: string, transactionId: string): Promise<SingleTransactionResponse> {
    this.calls.push({ method: 'getTransactionById', args: [budgetId, transactionId] });
    const tx = this.transactions.get(transactionId);
    if (!tx || tx.deleted) {
      return Promise.reject(new Error('YNAB API error (404): Resource not found'));
    }
    return Promise.resolve({ transaction: { ...tx } });
  }

  createTransactions(
    budgetId: string,
    transactions: SaveTransaction[]
  ): Promise<SaveTransactionsResponse> {
    this.calls.push({ method: 'createTransactions', args: [budgetId, transactions] });
    const failure = this.nextCreateFailure;
    this.nextCreateFailure = undefined;
    if (failure?.when === 'before-commit') return Promise.reject(failure.error);
    const transaction_ids: string[] = [];
    const duplicate_import_ids: string[] = [];

    for (const tx of transactions) {
      if (tx.import_id && this.reservedImportIds.has(tx.import_id)) {
        duplicate_import_ids.push(tx.import_id);
        continue;
      }

      if (!this.accounts.some((a) => a.id === tx.account_id)) {
        throw new Error(`YNAB API error (400): unknown account_id "${tx.account_id}"`);
      }
      if (
        tx.category_id != null &&
        tx.category_id !== SPLIT_PSEUDO_CATEGORY_ID &&
        !this.categoryExists(tx.category_id)
      ) {
        throw new Error(`YNAB API error (400): unknown category_id "${tx.category_id}"`);
      }

      const id = `t${this.nextTxNum++}`;
      const resolvedPayee = this.resolvePayee(tx.payee_id, tx.payee_name);
      const isSplit = (tx.subtransactions?.length ?? 0) > 0;
      const categoryId = isSplit ? SPLIT_PSEUDO_CATEGORY_ID : (tx.category_id ?? null);

      const full: Transaction = {
        id,
        date: tx.date,
        amount: tx.amount,
        memo: tx.memo ?? null,
        cleared: tx.cleared ?? 'uncleared',
        approved: tx.approved ?? false,
        flag_color: tx.flag_color ?? null,
        flag_name: null,
        account_id: tx.account_id,
        account_name: this.accountName(tx.account_id),
        payee_id: resolvedPayee.payee_id,
        payee_name: resolvedPayee.payee_name,
        category_id: categoryId,
        category_name: this.categoryName(categoryId),
        transfer_account_id: resolvedPayee.transfer_account_id,
        transfer_transaction_id: null,
        matched_transaction_id: null,
        import_id: tx.import_id ?? null,
        import_payee_name: null,
        import_payee_name_original: null,
        debt_transaction_type: null,
        deleted: false,
        subtransactions: isSplit ? this.buildSubtransactions(id, tx.subtransactions ?? []) : [],
      };

      if (full.import_id) this.reservedImportIds.add(full.import_id);
      this.transactions.set(id, full);
      this.createdList.push(full);
      transaction_ids.push(id);
    }

    if (failure?.when === 'after-commit') return Promise.reject(failure.error);
    return Promise.resolve({ transaction_ids, duplicate_import_ids });
  }

  updateTransaction(
    budgetId: string,
    transactionId: string,
    body: Partial<Omit<SaveTransaction, 'account_id'>>
  ): Promise<SingleTransactionResponse> {
    this.calls.push({ method: 'updateTransaction', args: [budgetId, transactionId, body] });
    const existing = this.transactions.get(transactionId);
    if (!existing || existing.deleted) {
      return Promise.reject(new Error('YNAB API error (404): Resource not found'));
    }

    const wasSplit = existing.subtransactions.length > 0;
    const composite =
      (this.opts.ignoreSplitOnCompositeIds ?? false) && COMPOSITE_SCHEDULED_ID.test(transactionId);
    const next: Transaction = { ...existing };

    // payee_name/import_id: import_id is deliberately NEVER applied (matches real YNAB).
    if (body.payee_name !== undefined) next.payee_name = body.payee_name ?? null;
    if (body.payee_id !== undefined) {
      const resolved = this.resolvePayee(body.payee_id, body.payee_name ?? next.payee_name);
      next.payee_id = resolved.payee_id;
      next.transfer_account_id = resolved.transfer_account_id;
    }
    if (body.memo !== undefined) next.memo = body.memo ?? null;
    if (body.approved !== undefined) next.approved = body.approved;
    if (body.cleared !== undefined) next.cleared = body.cleared;

    if (body.subtransactions !== undefined) {
      // A scheduled-occurrence id under the pessimistic option: the split conversion
      // silently does not apply — only payee/memo/approved above land.
      if (!composite) {
        next.category_id = SPLIT_PSEUDO_CATEGORY_ID;
        next.category_name = this.categoryName(SPLIT_PSEUDO_CATEGORY_ID);
        next.subtransactions = this.buildSubtransactions(transactionId, body.subtransactions);
      }
    } else if (body.category_id !== undefined) {
      next.category_id = body.category_id ?? null;
      next.category_name = this.categoryName(body.category_id ?? null);
    }

    // YNAB ignores date/amount changes on an ALREADY-split transaction (measured — see
    // "YNAB API gotchas" in docs/reference/sync-logic.md). `wasSplit` reflects state BEFORE this call, so a
    // create-as-split-then-update-date attempt is exactly what this guards. A scheduled
    // occurrence DOES take a date/amount update (verified against the live API with a
    // −600 card-payment placeholder) — only the pessimistic split-conversion case above is
    // dropped wholesale.
    const droppedConversion = composite && body.subtransactions !== undefined;
    if (!wasSplit && !droppedConversion) {
      if (body.date !== undefined) next.date = body.date;
      if (body.amount !== undefined) next.amount = body.amount;
    }

    this.transactions.set(transactionId, next);
    return Promise.resolve({ transaction: { ...next } });
  }

  /**
   * The bulk cleared PATCH (`PATCH /budgets/{b}/transactions`, decision 0156): all-or-nothing, an
   * unknown or deleted id rejects with YNAB's 404 and no row changes. `transactions` lists the rows
   * that changed. `last_reconciled_at` stays null here: whether a real PATCH moves it is measured
   * by a canary, not assumed.
   */
  updateTransactions(
    budgetId: string,
    items: readonly ClearedPatch[]
  ): Promise<SaveTransactionsResponse> {
    this.calls.push({ method: 'updateTransactions', args: [budgetId, items] });
    for (const item of items) {
      const existing = this.transactions.get(item.id);
      if (!existing || existing.deleted) {
        return Promise.reject(new Error('YNAB API error (404): Resource not found'));
      }
    }
    const transactions: Transaction[] = [];
    for (const item of items) {
      if (this.ignoredClearedIds.has(item.id)) continue;
      const existing = this.transactions.get(item.id);
      if (!existing) continue;
      const next: Transaction = { ...existing, cleared: item.cleared };
      this.transactions.set(item.id, next);
      transactions.push({ ...next });
    }
    return Promise.resolve({
      transaction_ids: transactions.map((t) => t.id),
      duplicate_import_ids: [],
      transactions,
    });
  }

  deleteTransaction(budgetId: string, transactionId: string): Promise<SingleTransactionResponse> {
    this.calls.push({ method: 'deleteTransaction', args: [budgetId, transactionId] });
    const existing = this.transactions.get(transactionId);
    if (!existing) {
      return Promise.reject(new Error('YNAB API error (404): Resource not found'));
    }
    const deletedTx: Transaction = { ...existing, deleted: true };
    this.transactions.set(transactionId, deletedTx);
    // import_id stays reserved in `reservedImportIds` — never freed on delete.
    return Promise.resolve({ transaction: deletedTx });
  }
}

// ── Compile-time assignability proof (never called) ────────────────────────────────
// YnabModel must satisfy BOTH the sync worker's structural `YnabPort` (sync-cli-core.ts)
// and the real `YnabClient`'s write/read surface the import/close routes use.
export function assertYnabModelTypes(y: YnabModel): {
  port: YnabPort;
  client: Pick<
    YnabClient,
    | 'createTransactions'
    | 'updateTransaction'
    | 'updateTransactions'
    | 'getTransactionById'
    | 'getTransactions'
    | 'getCategories'
    | 'getPayees'
    | 'getAccounts'
    | 'deleteTransaction'
  >;
} {
  return { port: y, client: y };
}
