/**
 * The bank's half of an account's balance check, kept while a sync fetches (`captureForCheck`),
 * so one sign-in serves both. Pure: the lane's fetch, the classifier and the log are handed in.
 *
 * The sync's rows must be exactly the ones it would have fetched alone: they become real
 * transactions. A bank's or Max's windows are therefore fetched as always, and so is every window
 * of a card reconciled by its bill but the one that ends today. That one is asked for with the
 * same dates and `keepAllRows`, never with an earlier start: the start also decides which billing
 * months the scraper library requests, so a wider one could put more rows in the sync. The sync
 * gets the rows dated inside the window, the library's own filter, and the check gets all of them.
 */
import { israelYmd } from './calendar.js';
import { BALANCE_BASIS, providerBalance } from './provider-balance.js';
import { syncedCheck, type ReconcileCheck } from './reconcile-check.js';
import { dedupeAcrossWindows, type AccountSyncInput } from './run-account-sync.js';
import { isSyncProvider } from './sync-providers.js';
import type { WorkerLog } from './log-file.js';
import type { LaneContext, ScrapedWindow } from './sync-cli-core.js';
import type { ProviderTransaction, ResolvedRowDirective } from './types.js';

export interface CheckCapture {
  /** One window of the sync: the rows the sync would get without the capture. */
  fetchWindow(input: AccountSyncInput, start: string, end: string): Promise<ProviderTransaction[]>;
  /**
   * The check of what was fetched, not yet compared with YNAB. Null when no window ended today
   * (the balance is only ever today's), that window's sign-in listed no account or gave no balance
   * (for a card, no bill list; an empty one is an answer), the cleared balance is not a number, or
   * the app does not sync the provider.
   */
  check(): ReconcileCheck | null;
}

export function captureForCheck(input: {
  acct: AccountSyncInput;
  now: number;
  ynabClearedMilli: number | undefined;
  fetchWindow: LaneContext['fetchWindow'];
  classify: (provider: string, rows: ProviderTransaction[]) => ResolvedRowDirective[];
  log?: WorkerLog;
}): CheckCapture {
  const { acct, now, ynabClearedMilli } = input;
  const today = israelYmd(now);
  const byBill = isSyncProvider(acct.provider) && BALANCE_BASIS[acct.provider] === 'bill';
  const windows: { start: string; end: string; fetched: ScrapedWindow }[] = [];

  return {
    fetchWindow: async (account, start, end): Promise<ProviderTransaction[]> => {
      const keepsAllRows = byBill && end === today;
      // The option is passed only when set, so every other fetch is exactly what it was.
      const fetched = keepsAllRows
        ? await input.fetchWindow(account, start, end, { keepAllRows: true })
        : await input.fetchWindow(account, start, end);
      windows.push({ start, end, fetched });
      if (!keepsAllRows) return fetched.rows;

      // A fetch that keeps every row leaves this count to its caller.
      const after = fetched.rows.filter((row) => row.date > end).length;
      if (after > 0) {
        input.log?.('bank.rows_after_window', {
          msg: `[sync] ${account.provider}: left out ${after} row(s) dated after the window`,
          provider: account.provider,
          accountId: account.ynabAccountId,
          attrs: { count: after },
        });
      }
      return fetched.rows
        .filter((row) => row.date >= start && row.date <= end)
        .map(({ billingDate, ...row }) => row);
    },

    check: (): ReconcileCheck | null => {
      const last = windows.at(-1);
      if (last?.end !== today || !isSyncProvider(acct.provider)) return null;
      const { bills, offCycleDebits } = last.fetched;
      const balance = providerBalance(acct.provider, last.fetched);
      // An answer with no account, no balance or no bill list must not replace a good check.
      if (last.fetched.noAccount) return null;
      if (byBill ? bills === undefined : balance.expectedClearedMilli === null) return null;
      if (ynabClearedMilli === undefined || !Number.isFinite(ynabClearedMilli)) return null;
      // A card's earlier windows were cut to their dates, so only its last one is whole.
      const first = byBill ? last : (windows[0] ?? last);
      const providerRows = byBill
        ? last.fetched.rows
        : dedupeAcrossWindows(windows.flatMap((w) => w.fetched.rows)).rows;
      return syncedCheck({
        ynabAccountId: acct.ynabAccountId,
        provider: acct.provider,
        now,
        window: { start: first.start, end: last.end },
        balance,
        ynabClearedMilli,
        providerRows,
        directives: input.classify(acct.provider, providerRows),
        ...(bills !== undefined ? { bills } : {}),
        ...(offCycleDebits !== undefined ? { offCycleDebits } : {}),
      });
    },
  };
}
