/**
 * FakeScraper — an in-memory stand-in for `ScraperClient`,
 * implementing `ScraperPort` (`src/sync/sync-cli-core.ts`) with canned rows keyed
 * by provider. An un-canned provider fails the fetch instead of returning empty,
 * so a scenario that forgets to `set()` rows for a provider it syncs fails loudly
 * rather than silently producing a zero-row session.
 */
import type { ScraperPort, ScraperFetchResult } from '@sync/sync-cli-core';
import type {
  ProviderType,
  ScrapedAccount,
  ScrapedTransaction,
} from '../../../../mcp-servers/israeli-banks/src/types.js';

export interface FakeScraperCall {
  provider: string;
  startDate: string;
  endDate: string | undefined;
  itemName: string | undefined;
}

/** One canned bank row, in the exact `ScrapedTransaction` shape `fetchWindowVia` normalizes
 *  (anchor: `src/sync/sync-cli-core.test.ts:1166-1177`). */
export function bankRow(input: {
  date: string;
  amount: number;
  description: string;
  identifier?: string;
  memo?: string;
  /** The day a card bills the row; the row's own day when left out. */
  billedOn?: string;
}): ScrapedTransaction {
  const timestamp = `${input.date}T10:00:00.000Z`;
  return {
    type: 'normal',
    date: timestamp,
    processedDate: input.billedOn === undefined ? timestamp : `${input.billedOn}T10:00:00.000Z`,
    originalAmount: input.amount,
    originalCurrency: 'ILS',
    chargedAmount: input.amount,
    description: input.description,
    status: 'completed',
    ...(input.identifier !== undefined ? { identifier: input.identifier } : {}),
    ...(input.memo !== undefined ? { memo: input.memo } : {}),
  };
}

/** What a bank says of an account beside its rows, which a balance check needs. */
export type CannedBalance = Pick<ScrapedAccount, 'balance' | 'bills' | 'offCycleDebits'>;

export class FakeScraper implements ScraperPort {
  private readonly rows = new Map<string, ScrapedTransaction[]>();
  private readonly balances = new Map<string, CannedBalance>();
  readonly calls: FakeScraperCall[] = [];

  /** Cans the rows returned for `provider`'s next fetch(es) — one account (`accountNumber:
   *  '0000'`), same as the harness's single-account scenarios. `balance` is what the account's
   *  balance or bills read; left out, the account has none. */
  set(provider: string, rows: ScrapedTransaction[], balance: CannedBalance = {}): void {
    this.rows.set(provider, rows);
    this.balances.set(provider, balance);
  }

  fetchTransactions(
    provider: ProviderType,
    startDate: Date,
    endDate?: Date,
    itemName?: string
  ): Promise<ScraperFetchResult> {
    this.calls.push({
      provider,
      startDate: startDate.toISOString(),
      endDate: endDate?.toISOString(),
      itemName,
    });
    const rows = this.rows.get(provider);
    if (!rows) {
      return Promise.resolve({
        success: false,
        errorType: 'generic',
        errorMessage: `FakeScraper: no rows canned for "${provider}"`,
      });
    }
    return Promise.resolve({
      success: true,
      accounts: [{ accountNumber: '0000', txns: rows, ...this.balances.get(provider) }],
    });
  }
}
