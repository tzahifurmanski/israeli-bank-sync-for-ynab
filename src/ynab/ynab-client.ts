/**
 * YNAB API Client
 *
 * A minimal, typed client for the YNAB API.
 * Fetches access token from 1Password at runtime via `execFileSync('op', ['read', ref], …)`
 * (argv, never a shell string) — the ref is validated by `assertSafeOpRef` first.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import type {
  ApiResponse,
  BudgetsResponse,
  AccountsResponse,
  TransactionsResponse,
  CategoriesResponse,
  ClearedPatch,
  SaveTransaction,
  SaveTransactionsResponse,
  SingleTransactionResponse,
  PayeesResponse,
} from './types.js';

const YNAB_API_BASE = 'https://api.ynab.com/v1';

/**
 * Same charset as israeli-banks' `OP_NAME_PATTERN` — this equality is pinned by a
 * test in `ynab-client.op.test.ts` that imports the israeli-banks module directly
 * and asserts `.source`/`.flags` match (duplicated on purpose: this module stays
 * self-contained, so the pinning test is the source of truth, not a shared import).
 * `OP_REF` below only splits the ref on `/` — `OP_NAME_PATTERN` is the SOLE charset
 * authority for each segment (it explicitly allows spaces, so a segment like
 * "My Vault" is valid; a leading `-` can't read as a flag; control characters,
 * quotes, `` ` ``, `$`, `;` never reach op).
 */
export const OP_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,127}$/u;
// Exported (in addition to `OP_NAME_PATTERN` above) so a test can pin it to the identical
// literal maintained independently in `src/credentials/op-location.ts`'s `OP_REF_PATTERN` —
// see `ynab-client.op.test.ts`. Not a shared import, for the same reason as above: this module
// stays self-contained.
export const OP_REF = /^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/;

/**
 * The bound on the one `op read` (DECISIONS #130), the same 120 s as the app's runner
 * (`src/credentials/op-exec.ts`, which this module does not import): time for a person to
 * answer the 1Password prompt. `execFileSync` blocks the process, so an `op` that never answers
 * would freeze it. SIGKILL, because `execFileSync` waits for the child to exit and SIGTERM can
 * be ignored.
 */
export const OP_READ_TIMEOUT_MS = 120_000;

const OP_READ_OPTIONS: ExecFileSyncOptionsWithStringEncoding = {
  encoding: 'utf-8',
  stdio: ['pipe', 'pipe', 'pipe'],
  timeout: OP_READ_TIMEOUT_MS,
  killSignal: 'SIGKILL',
};

/** The error `execFileSync` throws when its `timeout` killed the child (by shape: Node's realm). */
function isExecTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ETIMEDOUT'
  );
}

/** Throws (without echoing the ref) unless it is a well-formed op://<vault>/<item>/<field>. */
function assertSafeOpRef(ref: string): void {
  const m = OP_REF.exec(ref);
  if (
    !m ||
    !OP_NAME_PATTERN.test(m[1]!) ||
    !OP_NAME_PATTERN.test(m[2]!) ||
    !OP_NAME_PATTERN.test(m[3]!)
  ) {
    throw new Error(
      'Invalid 1Password reference: expected op://<vault>/<item>/<field> with plain names ' +
        '(letters, digits, spaces, ".", "_", "(", ")", "-").'
    );
  }
}

/** Configuration for the YNAB client */
export interface YnabClientConfig {
  /** 1Password secret reference for the access token (e.g., "op://Finance/YNAB/api_token") */
  accessTokenRef?: string;
  /** Direct access token (for testing only - prefer 1Password in production) */
  accessToken?: string;
  /** Per-request timeout (default 30 000 ms). A hung connection must not hang the sync worker. */
  timeoutMs?: number;
  /** Injectable sleep for the single 429 retry (tests pass a recorder). */
  sleep?: (ms: number) => Promise<void>;
  /** API base URL (default `https://api.ynab.com/v1`). Callers validate it; the spawned-worker test points it at a loopback fake. */
  baseUrl?: string;
  /** Told of every request once it is answered or has failed, for the app's log (DECISIONS #173). */
  onCall?: (call: YnabCall) => void;
}

/**
 * One request to YNAB, for a log: what was asked, never of whom. It holds no id, no query, no
 * body and not YNAB's own error text, which can name a row.
 */
export interface YnabCall {
  method: string;
  /** The path with each id replaced by what it is: `/budgets/{budget}/payees`. */
  path: string;
  /** Absent when YNAB did not answer. */
  status?: number;
  durationMs: number;
  /**
   * `refused`: any answer but a success. `rate_limited`: a 429 the client waits out and repeats
   * once. `unreadable`: YNAB answered, and what it sent is not JSON.
   */
  outcome: 'ok' | 'refused' | 'rate_limited' | 'timeout' | 'network' | 'unreadable';
  /** YNAB's id and name for a refusal, such as `404.2 resource_not_found`. */
  refusal?: string;
  /** How long the client waits before it repeats a rate-limited request. */
  waitMs?: number;
  /** What `fetch` threw, when YNAB did not answer. */
  error?: unknown;
}

/** What each part of a path names; the part after it is that thing's id. */
const ID_NAMES: Record<string, string> = {
  budgets: '{budget}',
  accounts: '{account}',
  transactions: '{transaction}',
  payees: '{payee}',
};

/** A request path for the log: a collection's name, then `{…}` where an id was, and no query. */
function pathTemplate(path: string): string {
  const parts = path.replace(/\?.*$/s, '').split('/').slice(1);
  // YNAB's paths alternate: a collection, one id in it, a collection inside that.
  return parts
    .map((part, i) => '/' + (i % 2 === 0 ? part : (ID_NAMES[parts[i - 1] ?? ''] ?? '{id}')))
    .join('');
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Retry-After in ms: seconds header → clamped to [1s, 60s]; absent/invalid → 1s. */
function retryAfterMs(response: Response): number {
  const raw = response.headers?.get?.('Retry-After');
  const seconds = raw === null || raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Whether a request was ended by its own time limit (Node names the error either way). */
function isTimeout(error: unknown): boolean {
  // Structural, not instanceof: a DOMException from AbortSignal.timeout fails
  // instanceof Error across realms (Jest's VM), and the branding must not depend
  // on the realm — see src/launcher/probe.ts.
  const name = errorName(error);
  return name === 'TimeoutError' || name === 'AbortError';
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : undefined;
}

/**
 * The message of the error `request` throws when YNAB answers with a non-OK status. One producer
 * and its parser ({@link isYnabRefusal}) sit side by side so the two cannot drift.
 */
function apiErrorMessage(status: number, detail: string): string {
  return `YNAB API error (${status}): ${detail}`;
}

/** YNAB's id and name for an error, each only in the shape YNAB documents, never other text. */
function refusalName(error: { id?: unknown; name?: unknown } | undefined): string | undefined {
  const parts = [
    typeof error?.id === 'string' && /^\d{3}(\.\d{1,2})?$/.test(error.id) ? error.id : '',
    typeof error?.name === 'string' && /^[a-z_]{1,40}$/.test(error.name) ? error.name : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

const API_ERROR_MESSAGE = /^YNAB API error \((\d{3})\): /;

/**
 * True when YNAB ANSWERED a request and refused it with a 4xx status, the one failure that proves
 * nothing was written. A timeout, a network failure and a 5xx are not refusals: the request may
 * have reached YNAB and been applied before the answer was lost, so a caller that re-sends a
 * create after one of those must expect YNAB to have it already (the import route's retry rule).
 *
 * Read from the message `request` builds (`YNAB API error (<status>): …`), the format every fake
 * of this client also throws. Anything else, a non-Error included, is not a refusal.
 */
export function isYnabRefusal(error: unknown): boolean {
  const status = ynabErrorStatus(error);
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * The HTTP status YNAB answered with, read from the message `request` builds, or `undefined` when
 * YNAB did not answer (a timeout, a network failure, anything that is not this client's error).
 * Lets a caller log the status without the error's detail, which can name a row.
 */
export function ynabErrorStatus(error: unknown): number | undefined {
  const message =
    typeof error === 'object' && error !== null && 'message' in error ? error.message : undefined;
  if (typeof message !== 'string') return undefined;
  const status = API_ERROR_MESSAGE.exec(message)?.[1];
  return status === undefined ? undefined : Number(status);
}

/**
 * URL-encodes one path segment (budgetId/accountId/type/transactionId/payeeId) so a
 * value containing `/`, spaces, or other reserved characters can't reshape the request
 * path. Never apply this to the literal path parts (`/budgets/`, `/accounts/`, …) or to
 * query-string values (those already go through `URLSearchParams`, which encodes on
 * its own).
 */
const seg = encodeURIComponent;

/**
 * YNAB API Client
 *
 * Provides typed methods for interacting with the YNAB API.
 */
export class YnabClient {
  private accessToken: string | null = null;
  private readonly config: YnabClientConfig;

  constructor(config: YnabClientConfig = {}) {
    this.config = config;
  }

  /**
   * Get the access token, fetching from 1Password if needed.
   */
  private getAccessToken(): string {
    if (this.accessToken) {
      return this.accessToken;
    }

    if (this.config.accessToken) {
      this.accessToken = this.config.accessToken;
      return this.accessToken;
    }

    const tokenRef = this.config.accessTokenRef ?? 'op://YNAB-Automation/ynab_api_token/password';
    assertSafeOpRef(tokenRef);

    try {
      // argv, never a shell string — the ref comes from env / caller config.
      this.accessToken = execFileSync('op', ['read', tokenRef], OP_READ_OPTIONS).trim();
      return this.accessToken;
    } catch (error) {
      if (isExecTimeout(error)) {
        // eslint-disable-next-line preserve-caught-error -- message only: the exec error's .stdout IS the secret value
        throw new Error(
          `1Password did not answer within ${OP_READ_TIMEOUT_MS / 1000} seconds while reading ` +
            `the YNAB access token from ${tokenRef}, so the server stopped waiting. If 1Password ` +
            `asked you to approve access, approve it (or unlock the 1Password app), then retry.`
        );
      }
      // eslint-disable-next-line preserve-caught-error -- message only: the exec error's .stdout IS the secret value
      throw new Error(
        `Failed to fetch YNAB access token from 1Password. ` +
          `Make sure you're signed in (run 'op signin') and the secret exists at ${tokenRef}. ` +
          `Original error: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Make an authenticated request to the YNAB API.
   */
  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown
  ): Promise<T> {
    const token = this.getAccessToken();
    const url = `${this.config.baseUrl ?? YNAB_API_BASE}${path}`;
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const requestInit: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };

    if (body !== undefined) {
      requestInit.body = JSON.stringify(body);
    }

    // `AbortSignal.timeout()` rejects with a DOMException named "TimeoutError" (Node
    // also uses "AbortError" in older runtimes) whose raw message ("The operation was
    // aborted due to timeout") names no limit and isn't obviously YNAB's — rebrand it
    // so a hung connection reads as a YNAB API problem, not a generic abort.
    const branded = (error: unknown): unknown =>
      isTimeout(error)
        ? new Error(`YNAB API request timed out after ${timeoutMs}ms`, { cause: error })
        : error;

    let startedAt = Date.now();
    const report = (call: Omit<YnabCall, 'method' | 'path' | 'durationMs'>): void => {
      const durationMs = Date.now() - startedAt;
      try {
        this.config.onCall?.({ method, path: pathTemplate(path), durationMs, ...call });
      } catch {
        // silent-ok: A log that fails must not make a request that YNAB applied look like one that failed.
      }
    };

    const fetchWithTimeoutError = async (init: RequestInit): Promise<Response> => {
      startedAt = Date.now();
      try {
        return await fetch(url, init);
      } catch (error) {
        report({ outcome: isTimeout(error) ? 'timeout' : 'network', error });
        if (isTimeout(error)) throw branded(error);
        // Named as YNAB's: Node's own "fetch failed" reads like the bank's (DECISIONS #180).
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`YNAB API could not be reached: ${why}`, { cause: error });
      }
    };

    let response = await fetchWithTimeoutError(requestInit);

    if (response.status === 429) {
      // YNAB allows 200 requests/hour; honour Retry-After ONCE, then surface the error.
      const waitMs = retryAfterMs(response);
      report({ outcome: 'rate_limited', status: response.status, waitMs });
      await (this.config.sleep ?? defaultSleep)(waitMs);
      response = await fetchWithTimeoutError({
        ...requestInit,
        signal: AbortSignal.timeout(timeoutMs),
      });
    }

    if (!response.ok) {
      const refused = { outcome: 'refused', status: response.status } as const;
      let errorText: string;
      try {
        errorText = await response.text();
      } catch (error) {
        report(refused);
        throw error;
      }
      let errorDetail: string;
      let refusal: string | undefined;

      try {
        const errorJson = JSON.parse(errorText) as {
          error?: { id?: unknown; name?: unknown; detail?: string };
        };
        errorDetail = errorJson.error?.detail ?? errorText;
        refusal = refusalName(errorJson.error);
      } catch {
        // silent-ok: the refusal is thrown below, with the text as it came.
        errorDetail = errorText;
      }
      report({ ...refused, ...(refusal !== undefined ? { refusal } : {}) });

      throw new Error(apiErrorMessage(response.status, errorDetail));
    }

    let json: ApiResponse<T>;
    try {
      json = (await response.json()) as ApiResponse<T>;
    } catch (error) {
      if (errorName(error) === 'SyntaxError') {
        report({ outcome: 'unreadable', status: response.status });
        // eslint-disable-next-line preserve-caught-error -- the parser's message quotes the answer, which can name a row
        throw new Error('YNAB API sent an answer that could not be read');
      }
      report({
        outcome: isTimeout(error) ? 'timeout' : 'network',
        status: response.status,
        error,
      });
      throw branded(error);
    }
    report({ outcome: 'ok', status: response.status });
    return json.data;
  }

  /**
   * Get all budgets for the authenticated user.
   */
  async getBudgets(): Promise<BudgetsResponse> {
    return this.request<BudgetsResponse>('GET', '/budgets');
  }

  /**
   * Get all accounts for a budget.
   *
   * @param budgetId - The budget ID (use "last-used" for the last accessed budget)
   */
  async getAccounts(budgetId: string): Promise<AccountsResponse> {
    return this.request<AccountsResponse>('GET', `/budgets/${seg(budgetId)}/accounts`);
  }

  /**
   * Get transactions for a budget.
   *
   * @param budgetId - The budget ID
   * @param options - Optional filters
   */
  async getTransactions(
    budgetId: string,
    options?: {
      accountId?: string;
      sinceDate?: string;
      type?: 'unapproved' | 'uncategorized';
    }
  ): Promise<TransactionsResponse> {
    let path: string;

    if (options?.accountId) {
      path = `/budgets/${seg(budgetId)}/accounts/${seg(options.accountId)}/transactions`;
    } else if (options?.type) {
      path = `/budgets/${seg(budgetId)}/transactions/${seg(options.type)}`;
    } else {
      path = `/budgets/${seg(budgetId)}/transactions`;
    }

    const params = new URLSearchParams();
    if (options?.sinceDate) {
      params.set('since_date', options.sinceDate);
    }

    const queryString = params.toString();
    if (queryString) {
      path += `?${queryString}`;
    }

    return this.request<TransactionsResponse>('GET', path);
  }

  /**
   * Get all categories for a budget.
   *
   * @param budgetId - The budget ID
   */
  async getCategories(budgetId: string): Promise<CategoriesResponse> {
    return this.request<CategoriesResponse>('GET', `/budgets/${seg(budgetId)}/categories`);
  }

  /**
   * Create one or more transactions.
   *
   * @param budgetId - The budget ID
   * @param transactions - The transactions to create
   */
  async createTransactions(
    budgetId: string,
    transactions: SaveTransaction[]
  ): Promise<SaveTransactionsResponse> {
    return this.request<SaveTransactionsResponse>(
      'POST',
      `/budgets/${seg(budgetId)}/transactions`,
      {
        transactions,
      }
    );
  }

  /**
   * Update an existing transaction.
   *
   * @param budgetId - The budget ID
   * @param transactionId - The transaction ID to update
   * @param transaction - Fields to update
   */
  async updateTransaction(
    budgetId: string,
    transactionId: string,
    // `date`/`amount` are legitimately updatable (the transfer-placeholder correction
    // writes bank truth onto an estimated placeholder); only `account_id` is immutable.
    // NB: YNAB IGNORES date/amount changes on SPLIT transactions (measured) — callers
    // guard that themselves (see toYnabTransferUpdates in src/sync/matcher.ts).
    transaction: Partial<Omit<SaveTransaction, 'account_id'>>
  ): Promise<SingleTransactionResponse> {
    return this.request<SingleTransactionResponse>(
      'PUT',
      `/budgets/${seg(budgetId)}/transactions/${seg(transactionId)}`,
      { transaction }
    );
  }

  /**
   * Set the `cleared` status of several existing transactions in one request (`PATCH
   * /budgets/{b}/transactions`, decision 0157). YNAB may silently leave a row unchanged (a split,
   * a transfer side): the answer's `transactions` lists what changed, and callers verify it.
   *
   * @param budgetId - The budget ID
   * @param transactions - Each row's id and its new cleared status
   */
  async updateTransactions(
    budgetId: string,
    transactions: readonly ClearedPatch[]
  ): Promise<SaveTransactionsResponse> {
    return this.request<SaveTransactionsResponse>(
      'PATCH',
      `/budgets/${seg(budgetId)}/transactions`,
      { transactions }
    );
  }

  /**
   * Delete a transaction.
   *
   * Non-obvious API behaviour, MEASURED against the live API (probe run ms0oo3wr,
   * 2026-07-25) — do not "correct" this from memory:
   *  - a deleted transaction keeps its `import_id` reserved, so the id can never be
   *    reused for a re-import;
   *  - the single-transaction `GET /budgets/{b}/transactions/{id}` returns **404** for a
   *    deleted row. It does NOT hand it back with `deleted: true`. The `deleted: true`
   *    tombstone appears only in the list/delta endpoint, which is why
   *    `mapYnabTransactions` filters on it. Anything verifying a delete must therefore
   *    treat a 404 as confirmation, not as an error.
   *
   * @param budgetId - The budget ID
   * @param transactionId - The transaction ID to delete
   */
  async deleteTransaction(
    budgetId: string,
    transactionId: string
  ): Promise<SingleTransactionResponse> {
    return this.request<SingleTransactionResponse>(
      'DELETE',
      `/budgets/${seg(budgetId)}/transactions/${seg(transactionId)}`
    );
  }

  /**
   * Get a single transaction by id.
   *
   * Unlike `getTransactions` (a list, optionally scoped to an account/date), this hits
   * `GET /transactions/{id}` directly, which is how the import reads a split back after
   * converting it. Whether it resolves a *composite* id (`{uuid}_{date}`, emitted for
   * scheduled/recurring transaction occurrences) the same way is not proven (decision 0025).
   *
   * @param budgetId - The budget ID
   * @param transactionId - The transaction ID (or composite scheduled-occurrence id)
   */
  async getTransactionById(
    budgetId: string,
    transactionId: string
  ): Promise<SingleTransactionResponse> {
    return this.request<SingleTransactionResponse>(
      'GET',
      `/budgets/${seg(budgetId)}/transactions/${seg(transactionId)}`
    );
  }

  /**
   * Get all payees for a budget.
   *
   * @param budgetId - The budget ID
   */
  async getPayees(budgetId: string): Promise<PayeesResponse> {
    return this.request<PayeesResponse>('GET', `/budgets/${seg(budgetId)}/payees`);
  }

  /**
   * Get transactions for a specific payee.
   *
   * @param budgetId - The budget ID
   * @param payeeId - The payee ID
   * @param options - Optional filters
   */
  async getPayeeTransactions(
    budgetId: string,
    payeeId: string,
    options?: {
      sinceDate?: string;
    }
  ): Promise<TransactionsResponse> {
    let path = `/budgets/${seg(budgetId)}/payees/${seg(payeeId)}/transactions`;

    const params = new URLSearchParams();
    if (options?.sinceDate) {
      params.set('since_date', options.sinceDate);
    }

    const queryString = params.toString();
    if (queryString) {
      path += `?${queryString}`;
    }

    return this.request<TransactionsResponse>('GET', path);
  }

  /**
   * Generate an import_id for a transaction.
   * Format: "YNAB:{amount}:{date}:{occurrence}"
   *
   * This ensures idempotency - the same import_id won't create duplicate transactions.
   *
   * @param amount - Amount in milliunits
   * @param date - Date in YYYY-MM-DD format
   * @param occurrence - Occurrence number (1-based) for same amount/date
   */
  static generateImportId(amount: number, date: string, occurrence: number = 1): string {
    return `YNAB:${amount}:${date}:${occurrence}`;
  }

  /**
   * Convert a regular currency amount to milliunits.
   * Example: 123.45 -> 123450
   *
   * @param amount - Amount in regular currency units
   */
  static toMilliunits(amount: number): number {
    return Math.round(amount * 1000);
  }

  /**
   * Convert milliunits to regular currency amount.
   * Example: 123450 -> 123.45
   *
   * @param milliunits - Amount in milliunits
   */
  static fromMilliunits(milliunits: number): number {
    return milliunits / 1000;
  }
}
