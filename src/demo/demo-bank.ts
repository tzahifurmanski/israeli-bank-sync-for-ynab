/**
 * demo-bank.ts — the demo's bank provider (DECISIONS #129).
 *
 * A `ScraperPort` (`src/sync/sync-cli-core.ts`), the seam the worker already has for choosing a
 * scraper: in demo mode `scripts/sync-cli.ts` builds its `scraperFor` selector from this class
 * instead of `ScraperClient`, and never imports the scraper library or launches a browser. It
 * answers each sign-in from `demo-dataset.ts` like a real login does: every card on the login,
 * the rows inside the requested window, the library's progress events in their real order, and a
 * sign-in that takes a few seconds (cancel-aware: the worker's own `sleep` is injected).
 * Dates are calendar days before "today", stamped as the Israel midnight instant a scraper uses.
 */
import type { FetchOptions, ScraperFetchResult, ScraperPort } from '../sync/sync-cli-core.js';
import type {
  ProviderType,
  ScrapedAccount,
  ScrapedTransaction,
} from '../../mcp-servers/israeli-banks/src/types.js';
import { addDaysYmd, israelDayStartMs, israelYmd } from '../sync/calendar.js';
import {
  DEMO_ACCOUNTS,
  DEMO_BANK_BILLS,
  DEMO_BANK_ROWS,
  demoAccountBalance,
  type DemoBankRow,
} from './demo-dataset.js';

/** How long a demo sign-in takes: short, but long enough to watch. */
export interface DemoBankTiming {
  /** Opening the "browser" before the login starts. */
  startMs: number;
  /** The sign-in itself. */
  signInMs: number;
  /** Reading the transactions after it. */
  fetchMs: number;
}

export const DEMO_BANK_TIMING: DemoBankTiming = { startMs: 400, signInMs: 2200, fetchMs: 900 };

export interface DemoBankOptions {
  now(): number;
  sleep(ms: number): Promise<void>;
  timing?: DemoBankTiming;
}

/** The Israel midnight `daysFromToday` days after `today`, as the ISO instant a scraper stamps. */
const dayInstant = (today: string, daysFromToday: number): string =>
  new Date(israelDayStartMs(addDaysYmd(today, daysFromToday))).toISOString();

/** One dataset row as the scraper library returns it, `today` being an Israel calendar day. */
export function demoScrapedTxn(row: DemoBankRow, today: string): ScrapedTransaction {
  const date = new Date(israelDayStartMs(addDaysYmd(today, -row.daysAgo))).toISOString();
  return {
    type: 'normal',
    date,
    // A bill-basis card's row carries the day its bill is charged, as the card companies do.
    processedDate: row.billingDay !== undefined ? dayInstant(today, row.billingDay) : date,
    originalAmount: row.amount,
    originalCurrency: 'ILS',
    chargedAmount: row.amount,
    description: row.description,
    status: 'completed',
    identifier: row.identifier,
    ...(row.memo !== undefined ? { memo: row.memo } : {}),
  };
}

/** Every account on one demo login, as it stands `today`; `undefined` for a login the demo lacks. */
export function demoLoginAccounts(
  provider: string,
  itemName: string | undefined,
  today: string
): ScrapedAccount[] | undefined {
  const accounts = DEMO_ACCOUNTS.filter(
    (a) => a.sync?.provider === provider && a.sync.itemName === itemName
  );
  if (accounts.length === 0) return undefined;
  return accounts.map((account) => ({
    accountNumber: account.sync?.accountNumber ?? '',
    balance: demoAccountBalance(account.key),
    txns: (DEMO_BANK_ROWS[account.key] ?? []).map((row) => demoScrapedTxn(row, today)),
    // A bill-basis card also reports its bills, as the card company does.
    ...(DEMO_BANK_BILLS[account.key] !== undefined
      ? {
          bills: (DEMO_BANK_BILLS[account.key] ?? []).map((b) => ({
            billingDate: dayInstant(today, b.billingDay),
            shekel: b.shekel,
            dollar: 0,
            euro: 0,
          })),
        }
      : {}),
  }));
}

export class DemoBank implements ScraperPort {
  private readonly timing: DemoBankTiming;

  constructor(private readonly opts: DemoBankOptions) {
    this.timing = opts.timing ?? DEMO_BANK_TIMING;
  }

  async fetchTransactions(
    provider: ProviderType,
    startDate: Date,
    endDate?: Date,
    itemName?: string,
    onProgress?: (type: string) => void,
    options?: FetchOptions
  ): Promise<ScraperFetchResult> {
    const progress = (type: string): void => onProgress?.(type);
    progress('START_SCRAPING');
    progress('INITIALIZING');
    await this.opts.sleep(this.timing.startMs);
    progress('LOGGING_IN');
    await this.opts.sleep(this.timing.signInMs);
    const accounts = demoLoginAccounts(provider, itemName, israelYmd(this.opts.now()));
    if (accounts === undefined) {
      progress('LOGIN_FAILED');
      return {
        success: false,
        errorType: 'invalidPassword',
        errorMessage: `demo bank: "${itemName ?? '(no item)'}" is not one of the demo logins`,
      };
    }
    progress('LOGIN_SUCCESS');
    await this.opts.sleep(this.timing.fetchMs);
    // A fetch that keeps every row (a bill-basis card's check, or its sync's window that ends
    // today) gets them all, the upcoming bill's rows included.
    const keepAll = options?.keepAllRows === true;
    const from = keepAll ? Number.NEGATIVE_INFINITY : startDate.getTime();
    const to = keepAll
      ? Number.POSITIVE_INFINITY
      : (endDate?.getTime() ?? Number.POSITIVE_INFINITY);
    progress('TERMINATING');
    progress('END_SCRAPING');
    return {
      success: true,
      accounts: accounts.map(({ bills, ...account }) => ({
        ...account,
        // Only a check that keeps every row is told the bills.
        ...(keepAll && bills !== undefined ? { bills } : {}),
        txns: account.txns.filter((t) => {
          const at = Date.parse(t.date);
          return at >= from && at <= to;
        }),
      })),
    };
  }
}
