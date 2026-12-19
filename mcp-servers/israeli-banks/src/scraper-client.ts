/**
 * Israeli Bank Scraper Client
 *
 * Wraps israeli-bank-scrapers with credential integration. Supports two
 * credential sources: an injected credential bundle (no `op` invoked, see
 * `ScraperClientConfig.credentials`), or, when no bundle is configured,
 * per-fetch 1Password `op read` calls (credentials are never stored). Reads
 * go through `execFileSync('op', ['read', ref], …)` (argv, never a shell
 * string) and the vault/item names are validated by `assertSafeOpName`
 * before they ever reach `op` — see `op-name.ts`.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import { createScraper, CompanyTypes } from 'israeli-bank-scrapers';
import {
  CREDENTIAL_FIELDS,
  toCardBalancesOutcome,
  resolveCredentialItemName,
  type ProviderType,
  type ProviderCredentials,
  type ScraperResult,
  type ScraperSuccessResult,
  type ScraperErrorType,
} from './types.js';
import { assertSafeOpName } from './op-name.js';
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

/** Configuration for the scraper client */
export interface ScraperClientConfig {
  /** 1Password vault name for credentials (default: "Finance") */
  vault?: string;
  /** Show browser during scraping (default: false) */
  showBrowser?: boolean;
  /** Timeout in milliseconds (default: 120000) */
  timeout?: number;
  /** Pre-loaded credentials keyed by 1Password item name (injected by the credential store). When set, `op` is never invoked. */
  credentials?: Record<string, Record<string, string>>;
  /** Extra Chromium flags for `puppeteer.launch` (the library's `args`). Unset = the default launch. */
  args?: readonly string[];
  /** Ask the library to read the Isracard/Amex card-list balance (a balance check only; default false). */
  fetchCardBalances?: boolean;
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
      fetchCardBalances: config.fetchCardBalances === true,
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

    assertSafeOpName('vault', this.vault);
    assertSafeOpName('item', itemName);
    const credentials: Record<string, string> = {};

    for (const field of fields) {
      const ref = `op://${this.vault}/${itemName}/${field}`;
      try {
        // argv, never a shell string — `itemName` can come from MCP tool input.
        const value = execFileSync('op', ['read', ref], OP_READ_OPTIONS).trim();
        credentials[field] = value;
      } catch (error) {
        if (isExecTimeout(error)) {
          // eslint-disable-next-line preserve-caught-error -- message only: the exec error's .stdout IS the secret value
          throw new Error(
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

    return credentials as unknown as ProviderCredentials;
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
   * @returns Scraper result with accounts and transactions
   */
  async fetchTransactions(
    provider: ProviderType,
    startDate: Date,
    endDate?: Date,
    itemName?: string,
    onProgress?: (type: string) => void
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
    // (added via patches/israeli-bank-scrapers+6.13.0.patch), so extend the real
    // options type rather than fall back to `any`.
    type ScraperOptionsWithEndDate = Parameters<typeof createScraper>[0] & {
      endDate?: Date;
      fetchCardBalances?: boolean;
    };
    const scraperOptions: ScraperOptionsWithEndDate = {
      companyId: companyType,
      startDate,
      ...(this.config.args !== undefined && { args: [...this.config.args] }), // the library wants string[]
    };

    // Pass endDate to scraper (requires patch, see patches/israeli-bank-scrapers+6.13.0.patch)
    if (endDate) {
      scraperOptions.endDate = endDate;
    }

    if (this.config.fetchCardBalances === true) {
      scraperOptions.fetchCardBalances = true;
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

    const result = await scrapeOnce(scraper, credentials, endDate);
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

/** Run one scrape and map it to a `ScraperResult`: rows past `endDate` dropped, errors typed. */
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
        account.txns = account.txns.filter((txn) => {
          const txnDate = new Date(txn.date).getTime();
          return txnDate <= endTime;
        });
      }
    }

    if (!result.success) {
      return {
        success: false,
        errorType: toScraperErrorType(result.errorType),
        errorMessage: result.errorMessage ?? '',
      };
    }
    // The library's typings do not declare the patched field: narrow it from `unknown`, and
    // drop anything that is not one of the known codes.
    const success = result as ScraperSuccessResult & { cardBalancesOutcome?: unknown };
    const outcome = toCardBalancesOutcome(success.cardBalancesOutcome);
    return {
      success: true,
      accounts: success.accounts,
      ...(outcome !== undefined ? { cardBalancesOutcome: outcome } : {}),
    };
  } catch (error) {
    return {
      success: false,
      errorType: 'generic',
      errorMessage: error instanceof Error ? error.message : String(error),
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
