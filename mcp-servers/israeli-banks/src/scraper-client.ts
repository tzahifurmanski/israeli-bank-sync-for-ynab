/**
 * Israeli Bank Scraper Client
 *
 * Wraps israeli-bank-scrapers with credential integration. Supports two
 * credential sources: an injected credential bundle (no `op` invoked, see
 * `ScraperClientConfig.credentials`), or, when no bundle is configured,
 * per-fetch 1Password `op read` calls (credentials are never stored). Reads
 * go through `execFileSync('op', ['read', ref], …)` (argv, never a shell
 * string) and every name is validated by `loginFieldRef` before it ever
 * reaches `op` — see `op-name.ts`.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import { createScraper, CompanyTypes } from 'israeli-bank-scrapers';
import {
  CREDENTIAL_FIELDS,
  resolveCredentialItemName,
  type ProviderType,
  type ProviderCredentials,
  type ScraperResult,
  type ScraperErrorType,
} from './types.js';
import { loginFieldRef, savedOneZeroToken, type LoginSource } from './login-source.js';
import { LOGIN_REQUEST_URLS, createLoginWatch, type LoginWatch } from './login-check.js';

/**
 * The bound on one `op read` (DECISIONS #130), the same 120 s as the app's runner
 * (`src/credentials/op-exec.ts`, which this workspace cannot import): time for a person to answer
 * the 1Password prompt. `execFileSync` blocks the server, so an `op` that never answers would
 * freeze it. SIGKILL, because `execFileSync` waits for the child to exit and SIGTERM can be
 * ignored.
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

/** 1Password did not answer in time: said at once, never followed by another read. */
class OpReadTimeoutError extends Error {}

/** One `op read`, trimmed. Its error names the field and the reference, never op's output. */
function readField(field: string, provider: ProviderType, ref: string): string {
  try {
    // argv, never a shell string: an item name can come from MCP tool input.
    return execFileSync('op', ['read', ref], OP_READ_OPTIONS).trim();
  } catch (error) {
    if (isExecTimeout(error)) {
      // Message only, no `cause`: the exec error's .stdout IS the secret value.
      throw new OpReadTimeoutError(
        `1Password did not answer within ${OP_READ_TIMEOUT_MS / 1000} seconds while reading ` +
          `${field} for ${provider} from ${ref}, so the server stopped waiting. If 1Password ` +
          `asked you to approve access, approve it (or unlock the 1Password app), then retry.`
      );
    }
    // eslint-disable-next-line preserve-caught-error -- message only: the exec error's .stdout IS the secret value
    throw new Error(
      `Failed to fetch ${field} for ${provider} from 1Password. ` +
        `Make sure you're signed in (run 'op signin') and the secret exists at ${ref}. ` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Configuration for the scraper client */
export interface ScraperClientConfig {
  /** 1Password vault name for credentials (default: "Finance") */
  vault?: string;
  /**
   * Where each login is, keyed by its item name (`config/accounts.json`'s `logins`, DECISIONS
   * #175). Read again on every fetch; what it throws becomes the fetch's error.
   */
  logins?: () => Readonly<Record<string, LoginSource>>;
  /** The reference of the item the app keeps its OneZero tokens in (`savedTokensRef`). */
  oneZeroTokenRef?: string;
  /** Show browser during scraping (default: false) */
  showBrowser?: boolean;
  /** Timeout in milliseconds (default: 120000) */
  timeout?: number;
  /** Pre-loaded credentials keyed by 1Password item name (injected by the credential store). When set, `op` is never invoked. */
  credentials?: Record<string, Record<string, string>>;
  /** Extra Chromium flags for `puppeteer.launch` (the library's `args`). Unset = the default launch. */
  args?: readonly string[];
}

/** Map provider type string to CompanyTypes enum */
const PROVIDER_TO_COMPANY_TYPE: Record<ProviderType, CompanyTypes> = {
  hapoalim: CompanyTypes.hapoalim,
  leumi: CompanyTypes.leumi,
  discount: CompanyTypes.discount,
  mercantile: CompanyTypes.mercantile,
  mizrahi: CompanyTypes.mizrahi,
  otsarHahayal: CompanyTypes.otsarHahayal,
  beinleumi: CompanyTypes.beinleumi,
  union: CompanyTypes.union,
  visaCal: CompanyTypes.visaCal,
  max: CompanyTypes.max,
  isracard: CompanyTypes.isracard,
  amex: CompanyTypes.amex,
  oneZero: CompanyTypes.oneZero,
  massad: CompanyTypes.massad,
  yahav: CompanyTypes.yahav,
  behatsdaa: CompanyTypes.behatsdaa,
  beyahadBishvilha: CompanyTypes.beyahadBishvilha,
};

/**
 * Israeli Bank Scraper Client
 *
 * Provides a secure interface to israeli-bank-scrapers with 1Password integration.
 */
export class ScraperClient {
  private readonly config: ScraperClientConfig;
  private readonly vault: string;

  constructor(config: ScraperClientConfig = {}) {
    this.config = {
      vault: config.vault ?? 'Finance',
      showBrowser: config.showBrowser ?? false,
      timeout: config.timeout ?? 120000,
      ...(config.credentials !== undefined && { credentials: config.credentials }),
      ...(config.args !== undefined && { args: config.args }),
      ...(config.logins !== undefined && { logins: config.logins }),
      ...(config.oneZeroTokenRef !== undefined && { oneZeroTokenRef: config.oneZeroTokenRef }),
    };
    this.vault = config.vault ?? 'Finance';
  }

  /**
   * Get credentials for a provider.
   *
   * If an injected credential bundle is configured (`ScraperClientConfig.credentials`),
   * looks up the item there and builds a fresh object containing exactly the
   * required fields — `op` is never invoked. Otherwise fetches each required
   * field from 1Password via `op read`.
   *
   * @param provider - The provider type
   * @param customItemName - Optional custom 1Password item name (for multiple accounts)
   * @returns Credentials object
   */
  private getCredentials(provider: ProviderType, customItemName?: string): ProviderCredentials {
    const fields = CREDENTIAL_FIELDS[provider];
    if (!fields) {
      throw new Error(`Unknown provider: ${provider}`);
    }

    const itemName = resolveCredentialItemName(provider, customItemName);

    if (this.config.credentials) {
      const item = this.config.credentials[itemName];
      if (!item) {
        throw new Error(
          `Credential item "${itemName}" for provider "${provider}" was not found in the injected credential bundle.`
        );
      }

      const credentials: Record<string, string> = {};
      for (const field of fields) {
        const value = item[field];
        if (!value) {
          throw new Error(
            `Credential item "${itemName}" for provider "${provider}" is missing field "${field}" in the injected credential bundle.`
          );
        }
        credentials[field] = value;
      }

      return credentials as unknown as ProviderCredentials;
    }

    const source = this.config.logins?.()[itemName];
    const credentials: Record<string, string> = {};
    for (const field of fields) {
      credentials[field] =
        field === 'otpLongTermToken'
          ? this.readOneZeroToken(itemName, source)
          : readField(field, provider, loginFieldRef(itemName, field, source, this.vault));
    }

    return credentials as unknown as ProviderCredentials;
  }

  /**
   * A OneZero login's long-lived token: the one the app saved. It comes first because every new
   * sign-in is saved there and ends the older token (DECISIONS #100). With none saved, a login
   * with no entry in the settings may still hold one in its own item, as before.
   */
  private readOneZeroToken(itemName: string, source: LoginSource | undefined): string {
    const field = 'otpLongTermToken';
    const savedRef = this.config.oneZeroTokenRef;
    const ownRef = loginFieldRef(itemName, field, undefined, this.vault);
    if (savedRef === undefined) return readField(field, 'oneZero', ownRef);
    let cause: unknown;
    try {
      const saved = savedOneZeroToken(readField(field, 'oneZero', savedRef), itemName);
      if (saved !== undefined) return saved;
    } catch (error) {
      if (error instanceof OpReadTimeoutError) throw error;
      cause = error;
    }
    if (source === undefined) {
      try {
        return readField(field, 'oneZero', ownRef);
      } catch (error) {
        if (error instanceof OpReadTimeoutError) throw error;
        cause ??= error;
      }
    }
    throw new Error(
      `1Password has no saved OneZero token for "${itemName}" (looked in ${savedRef}). Start the ` +
        `app, sync OneZero and click "Refresh token" there: one phone call saves it.`,
      { cause }
    );
  }

  /**
   * Fetch transactions from a provider.
   *
   * @param provider - The provider type (e.g., 'hapoalim', 'visaCal')
   * @param startDate - Start date for transactions
   * @param endDate - Optional end date (defaults to now)
   * @param itemName - Optional custom 1Password item name (for multiple accounts per provider)
   * @param onProgress - Optional: receives each of the library's progress event types
   *   (`LOGGING_IN`, `LOGIN_SUCCESS`, …) as the scrape reaches it — the sync worker times a
   *   login's steps from them. Subscribed only when given.
   * @param options - `keepAllRows`: keep every row the bank returns, turning off the library's
   *   own date filter and this client's drop of rows dated after `endDate`. The app's worker sets
   *   it for a card reconciled by its bill (Visa Cal dates a later instalment in its own month,
   *   so a row on the upcoming bill can be dated after today): for a balance check, and for a
   *   sync's window that ends today, where the caller cuts the rows back to the window.
   * @returns Scraper result with accounts and transactions
   */
  async fetchTransactions(
    provider: ProviderType,
    startDate: Date,
    endDate?: Date,
    itemName?: string,
    onProgress?: (type: string) => void,
    options?: { keepAllRows?: boolean }
  ): Promise<ScraperResult> {
    const companyType = PROVIDER_TO_COMPANY_TYPE[provider];
    if (!companyType) {
      return {
        success: false,
        errorType: 'generic',
        errorMessage: `Unknown provider: ${provider}`,
      };
    }

    // Get credentials from 1Password
    let credentials: ProviderCredentials;
    try {
      credentials = this.getCredentials(provider, itemName);
    } catch (error) {
      return {
        success: false,
        errorType: 'generic',
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    // Create scraper options. endDate isn't in the published ScraperOptions yet
    // (added via patches/israeli-bank-scrapers+6.13.3.patch), so extend the real
    // options type rather than fall back to `any`.
    type ScraperOptionsWithEndDate = Parameters<typeof createScraper>[0] & { endDate?: Date };
    const scraperOptions: ScraperOptionsWithEndDate = {
      companyId: companyType,
      startDate,
      ...(this.config.args !== undefined && { args: [...this.config.args] }), // the library wants string[]
    };

    // Pass endDate to scraper (requires patch, see patches/israeli-bank-scrapers+6.13.3.patch)
    if (endDate) {
      scraperOptions.endDate = endDate;
    }

    const keepAllRows = options?.keepAllRows === true;
    if (keepAllRows) {
      scraperOptions.outputData = { enableTransactionsFilterByDate: false };
    }

    if (this.config.showBrowser !== undefined) {
      scraperOptions.showBrowser = this.config.showBrowser;
    }

    if (this.config.timeout !== undefined) {
      scraperOptions.timeout = this.config.timeout;
    }

    // Where the login request is known (Visa Cal), watch it: did it carry the saved values?
    // Only a yes/no comes back (login-check.ts, DECISIONS #96).
    const loginUrl = LOGIN_REQUEST_URLS[provider];
    let loginWatch: LoginWatch | undefined;
    if (loginUrl !== undefined) {
      const watch = createLoginWatch(
        loginUrl,
        Object.values(credentials as unknown as Record<string, string>)
      );
      loginWatch = watch;
      scraperOptions.preparePage = (page): Promise<void> => {
        watch.attach(page);
        return Promise.resolve();
      };
    }

    // Create and run scraper
    const scraper = createScraper(scraperOptions);
    if (onProgress) scraper.onProgress((_companyId, payload) => onProgress(payload.type));

    const result = await scrapeOnce(scraper, credentials, keepAllRows ? undefined : endDate);
    const loginCheck = await loginWatch?.result();
    return loginCheck !== undefined ? { ...result, loginCheck } : result;
  }

  /**
   * Get the list of supported providers.
   */
  static getSupportedProviders(): ProviderType[] {
    return Object.keys(PROVIDER_TO_COMPANY_TYPE) as ProviderType[];
  }

  /**
   * Get the required credential fields for a provider.
   */
  static getCredentialFields(provider: ProviderType): string[] {
    return CREDENTIAL_FIELDS[provider] ?? [];
  }
}

/** Run one scrape and map it to a `ScraperResult`: rows past `endDate` (when given) dropped, errors typed. */
async function scrapeOnce(
  scraper: ReturnType<typeof createScraper>,
  credentials: ProviderCredentials,
  endDate: Date | undefined
): Promise<ScraperResult> {
  try {
    const result = await scraper.scrape(credentials);

    // Filter transactions by end date if specified
    if (result.success && endDate && result.accounts) {
      const endTime = endDate.getTime();
      for (const account of result.accounts) {
        const before = account.txns.length;
        account.txns = account.txns.filter((txn) => {
          const txnDate = new Date(txn.date).getTime();
          return txnDate <= endTime;
        });
        const rowsAfterEnd = before - account.txns.length;
        if (rowsAfterEnd > 0) Object.assign(account, { rowsAfterEnd });
      }
    }

    if (!result.success) {
      return {
        success: false,
        errorType: toScraperErrorType(result.errorType),
        errorMessage: result.errorMessage ?? '',
      };
    }
    return result as ScraperResult;
  } catch (error) {
    return {
      success: false,
      errorType: 'generic',
      errorMessage: error instanceof Error ? error.message : String(error),
      thrown: error,
    };
  }
}

/**
 * The library reports SCREAMING_CASE `ScraperErrorTypes` (`INVALID_PASSWORD`, `TIMEOUT`, …),
 * not the camelCase `ScraperErrorType` this client declares — map them at the boundary so
 * every consumer can compare exactly. Unknown types (`ACCOUNT_BLOCKED`, …) become `generic`.
 */
const LIBRARY_ERROR_TYPES: Record<string, ScraperErrorType> = {
  invalidpassword: 'invalidPassword',
  changepassword: 'changePassword',
  timeout: 'timeout',
  generalerror: 'general',
  general: 'general',
  twofactorretrievermissing: 'twoFactorRetrieverMissing',
};

function toScraperErrorType(libraryType: string | undefined): ScraperErrorType {
  return LIBRARY_ERROR_TYPES[(libraryType ?? '').toLowerCase().replace(/_/g, '')] ?? 'generic';
}
