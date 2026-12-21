/**
 * Billing dates and bills in a check (decision 0163): the rows' `billingDate`, the bills and the
 * off-cycle debits reach a check's window only for a bill-basis provider, a check asks the
 * scraper to keep every row, and a sync's scrape, sessions and shared sign-ins never see any of
 * it.
 */
import {
  runInLanes,
  runSyncJob,
  type LaneContext,
  type ScrapedWindow,
  type ScraperFetchResult,
  type ScraperPort,
} from './sync-cli-core.js';
import { NO_SPAN } from './sync-timings.js';
import type { AccountSyncInput } from './run-account-sync.js';
import type { SyncEvent } from './sync-events.js';
import type { SyncSession } from './types.js';
import {
  accountInput,
  itemAt,
  jobDeps,
  jobSpec,
  scrapedTxn,
  ynabPort,
} from './test-support/index.js';

type FetchOptions = { keepAllRows?: boolean } | undefined;

/** A bank that answers from a script and records the option each sign-in was given. */
function optionRecorder(results: ScraperFetchResult[]): ScraperPort & { options: FetchOptions[] } {
  const queue = [...results];
  const options: FetchOptions[] = [];
  return {
    options,
    fetchTransactions: (
      _provider,
      _start,
      _end,
      _item,
      _progress,
      opts
    ): Promise<ScraperFetchResult> => {
      options.push(opts);
      const next = queue.shift();
      if (!next) throw new Error('unexpected sign-in');
      return Promise.resolve(next);
    },
  };
}

const account = (
  id: string,
  number: string,
  over: Partial<AccountSyncInput> = {}
): AccountSyncInput =>
  accountInput({
    ynabAccountId: id,
    ynabAccountName: id,
    provider: 'isracard',
    itemName: 'Isracard-A',
    providerAccountNumber: number,
    startDate: '2026-05-01',
    ...over,
  });

const BILLS = [
  { billingDate: '2026-05-31T21:00:00.000Z', shekel: '1,234.50', dollar: 0, euro: 0 },
  { billingDate: 'soon', shekel: 5, dollar: 0, euro: 0 },
];
const OFF_CYCLE = [{ date: '2026-05-31T21:00:00.000Z', shekel: '615.30' }];

const loginWith = (extra: Record<string, unknown> = {}): ScraperFetchResult => ({
  success: true,
  accounts: [
    {
      accountNumber: '7101',
      balance: -10,
      // processedDate is the bill's day: 2026-06-01 Israel
      txns: [scrapedTxn({ processedDate: '2026-05-31T21:00:00.000Z' })],
      ...extra,
    },
    {
      accountNumber: '7102',
      txns: [scrapedTxn({ processedDate: '2026-05-31T21:00:00.000Z', description: 'Other card' })],
    },
  ],
});

/** Runs the lanes for `accounts`, giving each account's fetch the options in `optionsFor`. */
async function windows(
  accounts: AccountSyncInput[],
  bank: ScraperPort,
  optionsFor: (acct: AccountSyncInput) => { keepAllRows?: boolean } | undefined
): Promise<Map<string, ScrapedWindow>> {
  const out = new Map<string, ScrapedWindow>();
  const spec = jobSpec({ kind: 'check', accounts });
  await runInLanes(
    spec,
    jobDeps({ scraperFor: () => bank }),
    () => {},
    NO_SPAN,
    async (acct, ctx: LaneContext) => {
      const options = optionsFor(acct);
      out.set(
        acct.ynabAccountId,
        await (options === undefined
          ? ctx.fetchWindow(acct, '2026-05-01', '2026-05-31')
          : ctx.fetchWindow(acct, '2026-05-01', '2026-05-31', options))
      );
    },
    { loginOutcomes: new Map() }
  );
  return out;
}

describe('a check window carries the bill data', () => {
  it('gives an Isracard card its rows with billingDate, its bills and its off-cycle debits', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS, offCycleDebits: OFF_CYCLE })]);
    const got = await windows([account('A1', '7101')], bank, () => ({ keepAllRows: true }));
    const win = got.get('A1');

    expect(itemAt(win?.rows ?? [], 0).billingDate).toBe('2026-06-01');
    expect(win?.bills).toEqual([{ billingDate: '2026-06-01', shekel: 1234.5, dollar: 0, euro: 0 }]);
    expect(win?.offCycleDebits).toEqual([{ date: '2026-06-01', shekel: 615.3 }]);
    expect(bank.options).toEqual([{ keepAllRows: true }]);
  });

  it('gives a bill-basis card with none of them empty lists, not missing keys', async () => {
    const bank = optionRecorder([loginWith()]);
    const win = (await windows([account('A1', '7101')], bank, () => ({ keepAllRows: true }))).get(
      'A1'
    );

    expect(win?.bills).toEqual([]);
    expect(win?.offCycleDebits).toEqual([]);
  });

  it('gives Visa Cal bills and no off-cycle debits key at all', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS, offCycleDebits: OFF_CYCLE })]);
    const win = (
      await windows(
        [account('A1', '7101', { provider: 'visaCal', itemName: 'CAL' })],
        bank,
        () => ({
          keepAllRows: true,
        })
      )
    ).get('A1');

    expect(win?.bills).toHaveLength(1);
    expect(itemAt(win?.rows ?? [], 0).billingDate).toBe('2026-06-01');
    expect(win).not.toHaveProperty('offCycleDebits');
  });

  it.each(['hapoalim', 'max', 'oneZero'] as const)(
    'gives %s no billingDate, no bills and no off-cycle debits',
    async (provider) => {
      const bank = optionRecorder([loginWith({ bills: BILLS, offCycleDebits: OFF_CYCLE })]);
      const win = (
        await windows([account('A1', '7101', { provider, itemName: 'X' })], bank, () => ({
          keepAllRows: true,
        }))
      ).get('A1');

      expect(win).not.toHaveProperty('bills');
      expect(win).not.toHaveProperty('offCycleDebits');
      expect(itemAt(win?.rows ?? [], 0)).not.toHaveProperty('billingDate');
    }
  );

  it('leaves a sync-style fetch untouched: no billingDate, no bills, no off-cycle debits, no option', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS, offCycleDebits: OFF_CYCLE })]);
    const win = (await windows([account('A1', '7101')], bank, () => undefined)).get('A1');

    expect(win).not.toHaveProperty('bills');
    expect(win).not.toHaveProperty('offCycleDebits');
    expect(itemAt(win?.rows ?? [], 0)).not.toHaveProperty('billingDate');
    expect(bank.options).toEqual([undefined]);
  });
});

describe("a check's rows never leak into a sync through the shared sign-in", () => {
  const two = (): AccountSyncInput[] => [account('A1', '7101'), account('A2', '7102')];

  it('signs in again for a sync after a check that kept every row', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS }), loginWith()]);
    const got = await windows(two(), bank, (a) =>
      a.ynabAccountId === 'A1' ? { keepAllRows: true } : undefined
    );

    expect(bank.options).toEqual([{ keepAllRows: true }, undefined]);
    expect(itemAt(got.get('A2')?.rows ?? [], 0)).not.toHaveProperty('billingDate');
  });

  it('signs in again for a check after a sync', async () => {
    const bank = optionRecorder([loginWith(), loginWith({ bills: BILLS })]);
    const got = await windows(two(), bank, (a) =>
      a.ynabAccountId === 'A2' ? { keepAllRows: true } : undefined
    );

    expect(bank.options).toEqual([undefined, { keepAllRows: true }]);
    expect(got.get('A2')?.bills).toEqual([]); // card two has no bills, but its window is a check's
  });

  it('still shares one sign-in between two checks of one login', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS })]);
    const got = await windows(two(), bank, () => ({ keepAllRows: true }));

    expect(bank.options).toHaveLength(1);
    expect(got.get('A2')?.bills).toEqual([]); // card two has no bills, but its window is a check's
  });
});

describe('a sync of a bill-basis card is byte-for-byte what it was', () => {
  it('writes a session with no billingDate, bills or offCycleDebits, and asks for no option', async () => {
    const bank = optionRecorder([loginWith({ bills: BILLS, offCycleDebits: OFF_CYCLE })]);
    const sessions: SyncSession[] = [];
    const events: SyncEvent[] = [];
    await runSyncJob(
      jobSpec({ accounts: [account('A1', '7101')] }),
      jobDeps({
        scraperFor: () => bank,
        ynab: ynabPort(),
        writeSession: (s) => {
          sessions.push(s);
          return Promise.resolve('/tmp/x.json');
        },
      }),
      (e) => events.push(e)
    );

    expect(sessions).toHaveLength(1);
    const text = JSON.stringify(sessions);
    expect(text).not.toContain('billingDate');
    expect(text).not.toContain('bills');
    expect(text).not.toContain('offCycleDebits');
    expect(bank.options).toEqual([undefined]);
  });
});
