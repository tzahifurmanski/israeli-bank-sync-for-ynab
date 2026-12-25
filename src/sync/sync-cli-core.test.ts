import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseJobSpec,
  prepareJobSpec,
  makeEmitter,
  pickAccount,
  toDate,
  makeScraperSelector,
  fetchWindowVia,
  runSyncJob,
  INTERACTIVE_TIMEOUT_MS,
  SIGN_IN_WAIT_THRESHOLD_MS,
  type ScraperPort,
  type ScraperFactoryConfig,
  type ScraperFetchResult,
  type YnabAccountRaw,
  type SyncJobDeps,
} from './sync-cli-core.js';
import { redact, clearRegisteredSecretValues, registerSecretValues } from './redact.js';
import { maxMonthsForProvider, splitDateRange, syncLookbackStart } from './sync-windows.js';
import { buildSetupFailureEvents } from './sync-events.js';
import { CONFIG_GUIDANCE, ConfigFileError } from './config-files.js';
import type { SyncEvent } from './sync-events.js';
import {
  type AccountSyncInput,
  type AccountSyncDeps,
  type AccountSyncResult,
} from './run-account-sync.js';
import { normalizePayeeName } from './matcher.js';
import type { SyncSession, ProviderTransaction } from './types.js';
import type { ScrapedAccount } from '../../mcp-servers/israeli-banks/src/types.js';
import type { ProviderRules } from './provider-rules.js';
import type { CategoryRules } from './category-rules.js';
import type { RawYnabTxn } from './ynab-map.js';
import {
  accountInput as makeInput,
  reconcileCheck,
  jobSpec as makeJobSpec,
  jobSpec as makeValidSpec,
  ynabPort as makeYnabPort,
  jobDeps as makeJobDeps,
  JOB_NOW,
  scriptedScraper,
  scrapedTxn,
  itemAt,
  session as sessionOf,
  workerLogRecorder,
  type WorkerLogged,
} from './test-support/index.js';
import { toMilliunits } from './milliunits.js';
import type { ReconcileCheck } from './reconcile-check.js';
import { readReconcileCheck, writeReconcileCheck } from './reconcile-check-io.js';
import { YNAB_FULL_HISTORY_SINCE } from './reconcile-commit.js';

afterEach(() => {
  clearRegisteredSecretValues();
});

function makeFullSession(over: Partial<SyncSession> = {}): SyncSession {
  return {
    id: 'sess-1',
    createdAt: '2026-03-01T00:00:00.000Z',
    provider: 'max',
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Max - 7101',
    fetchDateRange: { start: '2026-03-01', end: '2026-03-31' },
    stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
    newTransactions: [],
    pendingUpdates: [],
    skippedTransactions: [],
    categories: [],
    payeeCategoryMap: [],
    existingPayees: [],
    status: 'pending_review',
    ...over,
  };
}

describe('parseJobSpec', () => {
  it('malformed JSON syntax throws exactly the generic message', () => {
    expect(() => parseJobSpec('{not json')).toThrow('invalid JobSpec JSON on stdin');
  });

  it('malformed JSON error message contains no fragment of the raw input', () => {
    let message = '';
    try {
      parseJobSpec('{"secret":"hunter2!!"');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message).toBe('invalid JobSpec JSON on stdin');
    expect(message).not.toContain('hunter2');
  });

  it('missing ynabAccessToken throws its exact message', () => {
    const raw = JSON.stringify({ credentials: { banks: {} } });

    expect(() => parseJobSpec(raw)).toThrow(
      'invalid JobSpec: missing or empty credentials.ynabAccessToken'
    );
  });

  it('empty-string ynabAccessToken throws the same message as missing', () => {
    const raw = JSON.stringify({ credentials: { ynabAccessToken: '', banks: {} } });

    expect(() => parseJobSpec(raw)).toThrow(
      'invalid JobSpec: missing or empty credentials.ynabAccessToken'
    );
  });

  it('missing credentials throws the ynabAccessToken message', () => {
    const raw = JSON.stringify({});

    expect(() => parseJobSpec(raw)).toThrow(
      'invalid JobSpec: missing or empty credentials.ynabAccessToken'
    );
  });

  it('non-object credentials throws the ynabAccessToken message', () => {
    const raw = JSON.stringify({ credentials: 'nope' });

    expect(() => parseJobSpec(raw)).toThrow(
      'invalid JobSpec: missing or empty credentials.ynabAccessToken'
    );
  });

  it('missing banks throws the banks message', () => {
    const raw = JSON.stringify({ credentials: { ynabAccessToken: 'SENTINEL_TOKEN' } });

    expect(() => parseJobSpec(raw)).toThrow('invalid JobSpec: credentials.banks must be an object');
  });

  it('array banks throws the banks message', () => {
    const raw = JSON.stringify({ credentials: { ynabAccessToken: 'SENTINEL_TOKEN', banks: [] } });

    expect(() => parseJobSpec(raw)).toThrow('invalid JobSpec: credentials.banks must be an object');
  });

  it('non-object banks throws the banks message', () => {
    const raw = JSON.stringify({
      credentials: { ynabAccessToken: 'SENTINEL_TOKEN', banks: 'nope' },
    });

    expect(() => parseJobSpec(raw)).toThrow('invalid JobSpec: credentials.banks must be an object');
  });

  it('accepts an empty banks object', () => {
    const spec = makeValidSpec();
    const raw = JSON.stringify(spec);

    expect(() => parseJobSpec(raw)).not.toThrow();
  });

  it('happy path returns the parsed spec', () => {
    const spec = makeValidSpec({ budgetId: 'budget-xyz', staggerMs: 45000 });
    const raw = JSON.stringify(spec);

    const result = parseJobSpec(raw);

    expect(result).toEqual(spec);
  });
});

describe('prepareJobSpec', () => {
  it('registers a bank credential field so redact scrubs it afterward', () => {
    const spec = makeValidSpec({
      credentials: {
        ynabAccessToken: 'SENTINEL_YNAB_TOKEN',
        banks: { BankHapoalim: { userCode: 'user1', password: 'hunter22' } },
      },
    });

    prepareJobSpec(JSON.stringify(spec));

    expect(redact('leaked hunter22 here')).not.toContain('hunter22');
  });

  it('registers the ynab access token so redact scrubs it afterward', () => {
    const spec = makeValidSpec({
      credentials: { ynabAccessToken: 'SENTINEL_YNAB_TOKEN_9999', banks: {} },
    });

    prepareJobSpec(JSON.stringify(spec));

    expect(redact('token was SENTINEL_YNAB_TOKEN_9999')).not.toContain('SENTINEL_YNAB_TOKEN_9999');
  });

  it('registers nothing after a failed parse, so redact leaves the value untouched', () => {
    expect(() => prepareJobSpec('{not json')).toThrow();

    expect(redact('still has hunter22 in it')).toContain('hunter22');
  });
});

describe('makeEmitter', () => {
  it('redacts event.message when present, leaving other fields untouched', () => {
    const lines: string[] = [];
    const emit = makeEmitter((line) => lines.push(line));
    const event: SyncEvent = {
      v: 1,
      accountId: 'acct-1',
      type: 'account-error',
      errorType: 'auth',
      message: 'failed to read op://Vault/Item/field',
    };

    emit(event);

    const parsed = JSON.parse(lines[0] ?? '') as SyncEvent;
    expect(parsed.message).not.toContain('op://Vault/Item/field');
    expect(parsed.accountId).toBe('acct-1');
    expect(parsed.errorType).toBe('auth');
    expect(parsed.type).toBe('account-error');
  });

  it('serializes an event with no message unchanged', () => {
    const lines: string[] = [];
    const emit = makeEmitter((line) => lines.push(line));
    const event: SyncEvent = { v: 1, accountId: 'acct-2', type: 'phase', phase: 'fetch' };

    emit(event);

    expect(JSON.parse(lines[0] ?? '')).toEqual(event);
  });

  it('writes exactly one newline-terminated line per call', () => {
    const lines: string[] = [];
    const emit = makeEmitter((line) => lines.push(line));

    emit({ v: 1, accountId: 'a', type: 'phase', phase: 'connect' });
    emit({ v: 1, accountId: 'b', type: 'phase', phase: 'match' });

    expect(lines).toHaveLength(2);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(lines[1]?.endsWith('\n')).toBe(true);
  });
});

describe('pickAccount — never guesses which card', () => {
  const accountA: ScrapedAccount = { accountNumber: '1111-2222', txns: [] };
  const accountB: ScrapedAccount = { accountNumber: '3333-4444', txns: [] };
  const two: ScrapedAccount[] = [accountA, accountB];

  it('matches by DIGIT SUFFIX, not substring: "4444" picks the account ending in 4444', () => {
    expect(pickAccount(two, '4444')).toEqual({ account: accountB });
  });

  it('suffix beats substring: "4444" picks 9999-4444 over 4444-0001', () => {
    const trickyA: ScrapedAccount = { accountNumber: '4444-0001', txns: [] };
    const trickyB: ScrapedAccount = { accountNumber: '9999-4444', txns: [] };

    expect(pickAccount([trickyA, trickyB], '4444')).toEqual({ account: trickyB });
  });

  it('a configured number that matches nothing is an ERROR naming the suffix and the scraped cards (masked to last 4) — never the first card', () => {
    const r = pickAccount(two, '9999');

    expect('error' in r).toBe(true);
    if ('error' in r) {
      expect(r.error).toContain('9999');
      expect(r.error).toContain('…2222');
      expect(r.error).toContain('…4444');
      expect(r.error).not.toContain('1111-2222');
    }
  });

  it('masks a configured providerAccountNumber in the error the same way scraped numbers are masked — never echoes it in full', () => {
    const r = pickAccount([{ accountNumber: '1111-2222', txns: [] }], '12345678');

    expect('error' in r).toBe(true);
    if ('error' in r) {
      expect(r.error).toContain('…5678');
      expect(r.error).not.toContain('12345678');
    }
  });

  it('a providerAccountNumber with no digits (e.g. a typo like "abcd") is an ERROR, never a silent single-account match', () => {
    const r = pickAccount([accountA], 'abcd');

    expect('error' in r).toBe(true);
    if ('error' in r) {
      expect(r.error).toContain('no digits');
    }
  });

  it('a configured number against ZERO scraped accounts is an ERROR naming the number, not a crash or a silent undefined', () => {
    const r = pickAccount([], '4444');

    expect('error' in r).toBe(true);
    if ('error' in r) {
      expect(r.error).toContain('4444');
      expect(r.error).toContain('none');
    }
  });

  it('without a configured number: exactly one scraped account is used as-is', () => {
    expect(pickAccount([accountA])).toEqual({ account: accountA });
  });

  it('without a configured number: zero accounts → { account: undefined } (nothing to import)', () => {
    expect(pickAccount([])).toEqual({ account: undefined });
  });

  it('without a configured number: two or more accounts is AMBIGUOUS → error telling the owner to set providerAccountNumber', () => {
    const r = pickAccount(two);

    expect('error' in r && /providerAccountNumber/.test(r.error)).toBe(true);
  });

  it('a configured number matching two scraped accounts is an ERROR asking for more digits', () => {
    const r = pickAccount(
      [
        { accountNumber: '1111-7101', txns: [] },
        { accountNumber: '2222-8101', txns: [] },
      ],
      '01'
    );

    expect(r).toEqual({
      error:
        'providerAccountNumber "…01" matches 2 of the accounts this login returned (…7101, ' +
        '…8101). Edit config/accounts.json: use more digits.',
    });
  });

  const overlapping: ScrapedAccount[] = [
    { accountNumber: '1111-7101', txns: [] },
    { accountNumber: '2222-8101', txns: [] },
  ];
  it.each<[string, ScrapedAccount[], string | undefined]>([
    ['no digits', [accountA], 'abcd'],
    ['no match', two, '9999'],
    ['two matches', overlapping, '01'],
    ['no number for a multi-account login', two, undefined],
  ])(
    'every refusal (%s) names config/accounts.json and what to change there (DECISIONS #122)',
    (_label, accounts, number) => {
      const r = pickAccount(accounts, number);

      expect('error' in r && r.error).toMatch(/Edit config\/accounts\.json: \S/);
    }
  );
});

describe('toDate — scrape-window bounds are Israel wall-clock instants', () => {
  it('summer start-of-day is 21:00Z the previous day (+3h)', () => {
    expect(toDate('2026-05-01', false).toISOString()).toBe('2026-04-30T21:00:00.000Z');
  });

  it('summer end-of-day is 20:59:59.999Z the same day', () => {
    expect(toDate('2026-05-01', true).toISOString()).toBe('2026-05-01T20:59:59.999Z');
  });

  it('winter bounds use +2h', () => {
    expect(toDate('2026-01-15', false).toISOString()).toBe('2026-01-14T22:00:00.000Z');
    expect(toDate('2026-01-15', true).toISOString()).toBe('2026-01-15T21:59:59.999Z');
  });

  it("encloses the scraper's local-midnight instant for the window's FIRST day (a UTC-midnight start dropped it) and excludes the next day's", () => {
    const firstDayRow = Date.parse('2026-04-30T21:00:00.000Z'); // a May-1 row scraped on an Israel host
    const nextDayRow = Date.parse('2026-05-01T21:00:00.000Z'); // a May-2 row
    expect(toDate('2026-05-01', false).getTime()).toBeLessThanOrEqual(firstDayRow);
    expect(toDate('2026-05-01', true).getTime()).toBeGreaterThanOrEqual(firstDayRow);
    expect(toDate('2026-05-01', true).getTime()).toBeLessThan(nextDayRow);
  });
});

/** Hand-rolled scraper factory fake — records every call's config and the scraper it returned. */
function makeFactory(): {
  factory: (cfg: ScraperFactoryConfig) => ScraperPort;
  calls: ScraperFactoryConfig[];
  scrapers: ScraperPort[];
} {
  const calls: ScraperFactoryConfig[] = [];
  const scrapers: ScraperPort[] = [];
  const factory = (cfg: ScraperFactoryConfig): ScraperPort => {
    calls.push(cfg);
    const scraper: ScraperPort = { fetchTransactions: () => Promise.reject(new Error('unused')) };
    scrapers.push(scraper);
    return scraper;
  };
  return { factory, calls, scrapers };
}

describe('makeScraperSelector', () => {
  it('a headless provider returns the default scraper, factory called once total', () => {
    const { factory, calls, scrapers } = makeFactory();
    const selector = makeScraperSelector(factory, {}, false);

    const result = selector('max');

    expect(result).toBe(scrapers[0]);
    expect(calls).toHaveLength(1);
  });

  it('hapoalim builds a second scraper with showBrowser+timeout and the same banks', () => {
    const banks = { BankHapoalim: { userCode: 'u', password: 'p' } };
    const { factory, calls, scrapers } = makeFactory();
    const selector = makeScraperSelector(factory, banks, false);

    const result = selector('hapoalim');

    expect(result).toBe(scrapers[1]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      credentials: banks,
      showBrowser: true,
      timeout: 600000,
      args: ['--remote-debugging-pipe'],
    });
  });

  it('isracard is interactive too (Cloudflare "verify you are human" needs a visible window)', () => {
    const { factory, calls, scrapers } = makeFactory();
    const selector = makeScraperSelector(factory, {}, false);

    const result = selector('isracard');

    expect(result).toBe(scrapers[1]);
    expect(calls[1]).toEqual({
      credentials: {},
      showBrowser: true,
      timeout: 600000,
      args: ['--remote-debugging-pipe'],
    });
    expect(selector('hapoalim')).toBe(result); // one visible-browser client for every interactive provider
    expect(calls).toHaveLength(2);
  });

  it('repeated interactive calls reuse the memoized scraper (factory not called again)', () => {
    const { factory, calls, scrapers } = makeFactory();
    const selector = makeScraperSelector(factory, {}, false);

    const first = selector('hapoalim');
    const second = selector('hapoalim');

    expect(first).toBe(second);
    expect(first).toBe(scrapers[1]);
    expect(calls).toHaveLength(2); // 1 default (eager) + 1 interactive (lazy, once)
  });

  it('a headless-only sequence never constructs the second scraper', () => {
    const { factory, calls } = makeFactory();
    const selector = makeScraperSelector(factory, {}, false);

    selector('max');
    selector('visaCal');
    selector('oneZero');

    expect(calls).toHaveLength(1);
  });

  it('the default scraper is built with showBrowser: true when the job requests it', () => {
    const { factory, calls } = makeFactory();

    makeScraperSelector(factory, {}, true);

    expect(calls[0]).toEqual({
      credentials: {},
      showBrowser: true,
      args: ['--remote-debugging-pipe'],
    });
  });

  it('the default scraper is built with showBrowser: false when the job requests it', () => {
    const { factory, calls } = makeFactory();

    makeScraperSelector(factory, {}, false);

    expect(calls[0]).toEqual({
      credentials: {},
      showBrowser: false,
      args: ['--remote-debugging-pipe'],
    });
  });
  // Puppeteer starts Chromium in a process group of its own. Over a pipe (fds 3/4) Chromium
  // exits when the worker dies, even by SIGKILL: the kernel closes the worker's ends. Over the
  // default WebSocket port it kept running (DECISIONS #85).
  it('every browser the worker launches talks to Puppeteer over a pipe, headless and visible', () => {
    const { factory, calls } = makeFactory();
    const selector = makeScraperSelector(factory, {}, false);

    selector('max'); // the headless default client
    selector('hapoalim'); // the visible client for interactive providers

    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.args)).toEqual([
      ['--remote-debugging-pipe'],
      ['--remote-debugging-pipe'],
    ]);
  });
});

/** Hand-rolled ScraperPort fake that always resolves `result` and never records args. */
function makeStubScraper(result: ScraperFetchResult): ScraperPort {
  return { fetchTransactions: () => Promise.resolve(result) };
}

describe('fetchWindowVia', () => {
  it('a provider in neither HEADLESS nor INTERACTIVE rejects as a config error naming the fix', async () => {
    const scraper = makeStubScraper({ success: true, accounts: [] });
    const input = makeInput({ provider: 'notAProvider' });

    await expect(fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31')).rejects.toMatchObject({
      syncErrorType: 'config',
      message:
        'The app cannot sync provider "notAProvider" yet. Edit config/accounts.json: remove ' +
        'this account, or map it to a provider the app supports.',
    });
  });

  it('a oneZero token-shaped failure rejects with syncErrorType tokenExpired', async () => {
    const scraper = makeStubScraper({
      success: false,
      errorType: 'generic',
      errorMessage:
        "Cannot destructure property 'idToken' of 'getIdTokenResponse.resultData' as it is undefined.",
    });
    const input = makeInput({ provider: 'oneZero' });

    await expect(fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31')).rejects.toMatchObject({
      syncErrorType: 'tokenExpired',
    });
  });

  // The owner's 2026-09-27 Max failure, as the library really returns it.
  it('a login that never redirected rejects as auth with a sign-in message, raw detail kept', async () => {
    const raw = 'waiting for redirect from https://www.max.co.il/login?ReturnURL=https:%2F%2Fx';
    const scraper = makeStubScraper({ success: false, errorType: 'timeout', errorMessage: raw });
    const input = makeInput({ provider: 'max' });

    const err: unknown = await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31').catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ syncErrorType: 'auth' });
    const { message } = err as Error;
    expect(message.startsWith('Sign-in failed — check the saved password.')).toBe(true);
    expect(message).toContain('"Max" login in 1Password'); // resolved default item name — no itemName on input
    expect(message.endsWith(`(${raw})`)).toBe(true);
  });

  it('a block/429-shaped failure rejects with syncErrorType blocked', async () => {
    const scraper = makeStubScraper({
      success: false,
      errorType: 'generic',
      errorMessage: 'HTTP 429: Block Automation',
    });
    const input = makeInput({ provider: 'isracard' });

    await expect(fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31')).rejects.toMatchObject({
      syncErrorType: 'blocked',
    });
  });

  it('a login page refused with a 403 rejects as blocked with the readable message', async () => {
    const scraper = makeStubScraper({
      success: false,
      errorType: 'generic',
      errorMessage:
        'Failed to navigate to url https://digital.isracard.co.il/personalarea/Login, status code: 403',
    });
    const input = makeInput({ provider: 'isracard' });

    const err: unknown = await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31').catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ syncErrorType: 'blocked' });
    expect((err as Error).message).toMatch(/^The bank refused to open its login page/);
  });

  it('a non-JSON (bot-wall) failure rejects as blocked with a readable message, not the raw one', async () => {
    const scraper = makeStubScraper({
      success: false,
      errorType: 'generic',
      errorMessage:
        'sending a request to the institute server returned with status code 403 and a non-JSON body',
    });
    const input = makeInput({ provider: 'oneZero' });

    await expect(fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31')).rejects.toMatchObject({
      syncErrorType: 'blocked',
      message:
        "oneZero's server answered with a web page instead of data (HTTP 403) — usually its bot " +
        'protection refusing the request. This is not a password or token problem; nothing was imported.',
    });
  });

  it('success with no accounts resolves an empty array', async () => {
    const scraper = makeStubScraper({ success: true, accounts: [] });
    const input = makeInput({ provider: 'max' });

    const result = await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31');

    expect(result).toEqual([]);
  });

  it('success maps rows through normalizeProviderTransaction', async () => {
    const scraper = makeStubScraper({
      success: true,
      accounts: [
        {
          accountNumber: '1234',
          txns: [
            {
              type: 'normal',
              date: '2026-05-10T23:30:00.000Z',
              processedDate: '2026-05-10T23:30:00.000Z',
              originalAmount: -55.5,
              originalCurrency: 'ILS',
              chargedAmount: -55.5,
              description: 'Test Cafe',
              memo: 'note',
              identifier: '123',
              status: 'completed',
              category: 'Food',
            },
          ],
        },
      ],
    });
    const input = makeInput({ provider: 'max' });

    const result = await fetchWindowVia(scraper, input, '2026-05-01', '2026-05-31');

    expect(result).toEqual([
      {
        date: '2026-05-11', // 23:30Z is 02:30 IDT on May 11
        amount: -55.5,
        description: 'Test Cafe',
        type: 'normal',
        identifier: '123',
        memo: 'note',
        providerCategory: 'Food',
      },
    ]);
  });

  it('passes itemName and the start/end window through to the scraper port', async () => {
    const calls: unknown[][] = [];
    const scraper: ScraperPort = {
      fetchTransactions: (...args) => {
        calls.push(args);
        return Promise.resolve({ success: true, accounts: [] });
      },
    };
    const input = makeInput({ provider: 'visaCal', itemName: 'Visa-Sam' });

    await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31');

    expect(calls).toHaveLength(1);
    const [provider, startDate, endDate, itemName] = calls[0] as [string, Date, Date, string?];
    expect(provider).toBe('visaCal');
    expect(startDate.toISOString()).toBe('2026-02-28T22:00:00.000Z'); // start of 2026-03-01 — winter, +2h
    expect(endDate.toISOString()).toBe('2026-03-31T20:59:59.999Z'); // end of 2026-03-31 — summer (+3h) after the 03-27 DST switch; one window's two bounds legitimately use different offsets
    expect(itemName).toBe('Visa-Sam');
  });

  it('a login returning TWO accounts with no providerAccountNumber configured rejects rather than guessing', async () => {
    const scraper = makeStubScraper({
      success: true,
      accounts: [
        { accountNumber: '1111-2222', txns: [] },
        { accountNumber: '3333-4444', txns: [] },
      ],
    });
    const input = makeInput({ provider: 'isracard' });

    const err: unknown = await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31').catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as { syncErrorType?: unknown }).syncErrorType).toBe('config');
    expect((err as Error).message).toContain('providerAccountNumber');
  });

  it('a configured providerAccountNumber matching none of the scraped accounts rejects naming that number', async () => {
    const scraper = makeStubScraper({
      success: true,
      accounts: [
        { accountNumber: '1111-2222', txns: [] },
        { accountNumber: '3333-4444', txns: [] },
      ],
    });
    const input = makeInput({ provider: 'isracard', providerAccountNumber: '9999' });

    const err: unknown = await fetchWindowVia(scraper, input, '2026-03-01', '2026-03-31').catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as { syncErrorType?: unknown }).syncErrorType).toBe('config');
    expect((err as Error).message).toContain('9999');
  });
});

// Sanity: INTERACTIVE_TIMEOUT_MS is a stable, exported constant (used above and by the
// worker's scraper selection) — guard it so a drift is caught here rather than silently
// changing scraper timeout behavior.
describe('INTERACTIVE_TIMEOUT_MS', () => {
  it('is ten minutes in milliseconds', () => {
    expect(INTERACTIVE_TIMEOUT_MS).toBe(600000);
  });
});

// ---------------------------------------------------------------------------
// runSyncJob
// ---------------------------------------------------------------------------

const EMPTY_PROVIDER_RULES: ProviderRules = { providers: {} };
const EMPTY_CATEGORY_RULES: CategoryRules = { rules: [] };
const NOW = JOB_NOW; // "today" = 2026-05-31
const ZERO_STATS = { fetched: 0, matched: 0, neu: 0, pending: 0, skipped: 0 } as const;

/** A stub runAccount that emits one account-done and returns zero stats — used where the test doesn't care about per-account behavior. */
function stubRunAccount(
  input: AccountSyncInput,
  _deps: AccountSyncDeps,
  onEvent: (e: SyncEvent) => void
): Promise<AccountSyncResult> {
  onEvent({ v: 1, accountId: input.ynabAccountId, type: 'account-done', ...ZERO_STATS });
  return Promise.resolve({ accountId: input.ynabAccountId, stats: { ...ZERO_STATS } });
}

describe('runSyncJob', () => {
  describe('says once when a rules file gave no rules (missing or empty live file)', () => {
    const SOME_PROVIDER_RULES: ProviderRules = {
      providers: { max: { skipRules: [{ zeroAmountOnly: true, reason: 'fee' }] } },
    };
    const SOME_CATEGORY_RULES = { rules: [{ pattern: 'x', categoryName: 'C' }] };

    async function diagFor(over: Partial<SyncJobDeps>): Promise<string[]> {
      const diag: string[] = [];
      await runSyncJob(
        makeJobSpec(),
        makeJobDeps({ logDiag: (l) => diag.push(l), ...over }),
        () => {}
      );
      return diag;
    }

    it('names config/provider-rules.json when there are no provider rules', async () => {
      const diag = await diagFor({ loadCategoryRules: () => Promise.resolve(SOME_CATEGORY_RULES) });
      expect(diag.filter((l) => l.includes('config/provider-rules.json'))).toHaveLength(1);
      expect(diag.some((l) => l.includes('config/category-rules.json'))).toBe(false);
    });

    it('names config/category-rules.json when there are no category rules', async () => {
      const diag = await diagFor({ loadProviderRules: () => Promise.resolve(SOME_PROVIDER_RULES) });
      expect(diag.filter((l) => l.includes('config/category-rules.json'))).toHaveLength(1);
      expect(diag.some((l) => l.includes('config/provider-rules.json'))).toBe(false);
    });

    it('says nothing when both files have rules', async () => {
      const diag = await diagFor({
        loadProviderRules: () => Promise.resolve(SOME_PROVIDER_RULES),
        loadCategoryRules: () => Promise.resolve(SOME_CATEGORY_RULES),
      });
      expect(diag).toEqual([]);
    });
  });

  it('setup failure: folds a YNAB-context error into buildSetupFailureEvents(...), redacted, and never runs an account', async () => {
    registerSecretValues(['SENTINEL_CONTEXT_SECRET']);
    const events: SyncEvent[] = [];
    const runAccountCalls: string[] = [];
    const spec = makeJobSpec({
      accounts: [makeInput({ ynabAccountId: 'acct-1' }), makeInput({ ynabAccountId: 'acct-2' })],
    });
    const rawMessage =
      'failed reading op://YNAB-Automation/ynab_api_token/password: SENTINEL_CONTEXT_SECRET';
    const deps = makeJobDeps({
      ynab: makeYnabPort({
        getTransactions: () => Promise.reject(new Error(rawMessage)),
      }),
      runAccount: (input) => {
        runAccountCalls.push(input.ynabAccountId);
        return Promise.reject(new Error('should never be called'));
      },
    });

    await runSyncJob(spec, deps, (e) => events.push(e));

    const expectedMessage = redact(rawMessage);
    expect(events).toEqual(buildSetupFailureEvents(['acct-1', 'acct-2'], expectedMessage));
    expect(expectedMessage).not.toContain('SENTINEL_CONTEXT_SECRET');
    expect(expectedMessage).not.toContain('op://YNAB-Automation');
    expect(runAccountCalls).toEqual([]);
  });

  describe('rules fail-loud', () => {
    it('a rejecting loadProviderRules rejects runSyncJob itself, with zero events emitted', async () => {
      const events: SyncEvent[] = [];
      const spec = makeJobSpec({ accounts: [makeInput()] });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.reject(new Error('provider-rules: bad regex in rule "x"')),
      });

      await expect(runSyncJob(spec, deps, (e) => events.push(e))).rejects.toThrow(
        'provider-rules: bad regex in rule "x"'
      );
      expect(events).toEqual([]);
    });

    it('a rejecting loadCategoryRules rejects runSyncJob itself, with zero events emitted', async () => {
      const events: SyncEvent[] = [];
      const spec = makeJobSpec({ accounts: [makeInput()] });
      const deps = makeJobDeps({
        loadCategoryRules: () => Promise.reject(new Error('category-rules: empty pattern')),
      });

      await expect(runSyncJob(spec, deps, (e) => events.push(e))).rejects.toThrow(
        'category-rules: empty pattern'
      );
      expect(events).toEqual([]);
    });

    it.each([
      ['loadProviderRules', 'provider-rules'],
      ['loadCategoryRules', 'category-rules'],
    ] as const)(
      'a rules file %s cannot use ends the job with ONE config job-error and no account run (DECISIONS #122)',
      async (loader, kind) => {
        const events: SyncEvent[] = [];
        let ynabCalls = 0;
        const spec = makeJobSpec({
          accounts: [makeInput(), makeInput({ ynabAccountId: 'acct-2' })],
        });
        const deps = makeJobDeps({
          [loader]: () =>
            Promise.reject(new ConfigFileError(kind, 'is not valid JSON at line 2, column 5: x')),
          ynab: makeYnabPort({
            getAccounts: () => {
              ynabCalls += 1;
              return Promise.resolve({ accounts: [] });
            },
          }),
        });

        await expect(runSyncJob(spec, deps, (e) => events.push(e))).resolves.toBeUndefined();

        expect(events).toEqual([
          {
            v: 1,
            accountId: '',
            type: 'job-error',
            errorType: 'config',
            message: `config/${kind}.json is not valid JSON at line 2, column 5: x. ${CONFIG_GUIDANCE[kind].fix}`,
          },
        ]);
        expect(ynabCalls).toBe(0);
      }
    );

    it('the job-error message is redacted like every other emitted message', async () => {
      registerSecretValues(['s3cr3t-value-7101']);
      const events: SyncEvent[] = [];
      const deps = makeJobDeps({
        loadProviderRules: () =>
          Promise.reject(new ConfigFileError('provider-rules', 'has s3cr3t-value-7101 in it')),
      });

      await runSyncJob(makeJobSpec({ accounts: [makeInput()] }), deps, (e) => events.push(e));

      expect(events[0]?.message).not.toContain('s3cr3t-value-7101');
      clearRegisteredSecretValues();
    });
  });

  it('ordering: both rules loaders complete before any ynab.* call', async () => {
    const order: string[] = [];
    const spec = makeJobSpec({ accounts: [] });
    const deps = makeJobDeps({
      loadProviderRules: () => {
        order.push('loadProviderRules');
        return Promise.resolve(EMPTY_PROVIDER_RULES);
      },
      loadCategoryRules: () => {
        order.push('loadCategoryRules');
        return Promise.resolve(EMPTY_CATEGORY_RULES);
      },
      ynab: makeYnabPort({
        getTransactions: () => {
          order.push('ynab.getTransactions');
          return Promise.resolve({ transactions: [] });
        },
        getCategories: () => {
          order.push('ynab.getCategories');
          return Promise.resolve({ category_groups: [] });
        },
        getPayees: () => {
          order.push('ynab.getPayees');
          return Promise.resolve({ payees: [] });
        },
        getAccounts: () => {
          order.push('ynab.getAccounts');
          return Promise.resolve({ accounts: [] });
        },
      }),
    });

    await runSyncJob(spec, deps, () => {});

    expect(order).toEqual([
      'loadProviderRules',
      'loadCategoryRules',
      'ynab.getTransactions',
      'ynab.getCategories',
      'ynab.getPayees',
      'ynab.getAccounts',
    ]);
  });

  it('cancellation: account 1 runs, account 2 is cancelled (never calls runAccount or sleep), all-done is still last', async () => {
    const events: SyncEvent[] = [];
    const runAccountCalls: string[] = [];
    const sleepCalls: number[] = [];
    let isCancelledCalls = 0;
    const spec = makeJobSpec({
      staggerMs: 45000,
      accounts: [
        makeInput({ ynabAccountId: 'acct-1', provider: 'max' }),
        makeInput({ ynabAccountId: 'acct-2', provider: 'max' }),
      ],
    });
    const deps = makeJobDeps({
      isCancelled: () => {
        isCancelledCalls += 1;
        return isCancelledCalls > 1; // false for account 1's check, true for account 2's
      },
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
      runAccount: (input, _accountDeps, onEvent) => {
        runAccountCalls.push(input.ynabAccountId);
        return stubRunAccount(input, _accountDeps, onEvent);
      },
    });

    await runSyncJob(spec, deps, (e) => events.push(e));

    expect(runAccountCalls).toEqual(['acct-1']);
    expect(events.map((e) => e.type)).toEqual(['account-done', 'cancelled', 'all-done']);
    expect(events[1]).toMatchObject({ accountId: 'acct-2', type: 'cancelled' });
    expect(sleepCalls).toEqual([]); // same-provider stagger never reached for the cancelled iteration
  });

  it('a cancel that arrives DURING the stagger sleep stops before the next account runs', async () => {
    const events: SyncEvent[] = [];
    const runAccountCalls: string[] = [];
    let cancelled = false;
    const spec = makeJobSpec({
      staggerMs: 45000,
      // Two logins of one bank: accounts on one login share it and never pause.
      accounts: [
        makeInput({ ynabAccountId: 'acct-1', provider: 'max', itemName: 'Max-A' }),
        makeInput({ ynabAccountId: 'acct-2', provider: 'max', itemName: 'Max-B' }),
      ],
    });
    const deps = makeJobDeps({
      isCancelled: () => cancelled,
      // A cancel-aware sleep returns early once a signal lands mid-stagger.
      sleep: () => {
        cancelled = true;
        return Promise.resolve();
      },
      runAccount: (input, accountDeps, onEvent) => {
        runAccountCalls.push(input.ynabAccountId);
        return stubRunAccount(input, accountDeps, onEvent);
      },
    });

    await runSyncJob(spec, deps, (e) => events.push(e));

    expect(runAccountCalls).toEqual(['acct-1']);
    expect(events.map((e) => e.type)).toEqual(['account-done', 'waiting', 'cancelled', 'all-done']);
    expect(events[1]).toMatchObject({ accountId: 'acct-2', type: 'waiting' }); // DECISIONS #103
    expect(events[2]).toMatchObject({ accountId: 'acct-2', type: 'cancelled' });
  });

  // `runAccountSync` isolates its OWN body, but until this task nothing wrapped the call
  // to it inside `runSyncJob`'s loop — a bug in the wiring around it (or a genuinely rejecting
  // fake in a test) killed the whole worker: no account-error for the failing account, the
  // remaining accounts never ran, and no all-done. This is the loop's own last-resort net.
  it('a rejecting runAccount is isolated: the remaining accounts still run and all-done still fires, message redacted', async () => {
    const events: SyncEvent[] = [];
    // One bank, so one lane: the account after the rejected one runs after it (each bank's lane
    // runs on its own, DECISIONS #102, so a second bank would never have waited for it).
    const spec = makeJobSpec({
      accounts: [
        makeInput({ ynabAccountId: 'acct-1', provider: 'max', itemName: 'Max-A' }),
        makeInput({ ynabAccountId: 'acct-2', provider: 'max', itemName: 'Max-B' }),
      ],
    });
    const deps = makeJobDeps({
      runAccount: (input, accountDeps, onEvent) => {
        if (input.ynabAccountId === 'acct-1') {
          return Promise.reject(new Error('boom op://YNAB-Automation/Max/password'));
        }
        return stubRunAccount(input, accountDeps, onEvent);
      },
    });

    await expect(runSyncJob(spec, deps, (e) => events.push(e))).resolves.toBeUndefined();

    expect(events.map((e) => e.type)).toEqual(['account-error', 'account-done', 'all-done']);
    expect(events[0]).toMatchObject({
      accountId: 'acct-1',
      type: 'account-error',
      errorType: 'unknown',
    });
    expect(events[0]!.message).toBeDefined();
    expect(events[0]!.message).not.toContain('op://YNAB-Automation');
    expect(events[1]).toMatchObject({ accountId: 'acct-2', type: 'account-done' });
    expect(events[2]).toEqual({ v: 1, accountId: '', type: 'all-done' });
  });

  describe('same-provider stagger', () => {
    // Staggering must key off "has this provider been seen before in this run",
    // not "was the immediately previous account this provider" — a different provider
    // sitting between two same-provider accounts must not reset the stagger. Real-world
    // stakes: Isracard's anti-automation block is IP-level and lasts DAYS, so missing a
    // stagger here is not a cosmetic ordering nit.
    // Each account here is its own login (its own 1Password item): accounts on one login
    // share it and never pause (sync-cli-core.shared-login.test.ts).
    it('a same-provider account still staggers when a different provider sits between the two occurrences', async () => {
      const trace: string[] = [];
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [
          makeInput({ ynabAccountId: 'a1', provider: 'isracard', itemName: 'Isracard-A' }),
          makeInput({ ynabAccountId: 'a2', provider: 'max' }),
          makeInput({ ynabAccountId: 'a3', provider: 'isracard', itemName: 'Isracard-B' }),
        ],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          trace.push(`sleep:${ms}`);
          return Promise.resolve();
        },
        runAccount: (input, accountDeps, onEvent) => {
          trace.push(`run:${input.ynabAccountId}`);
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(trace).toEqual(['run:a1', 'run:a2', 'sleep:45000', 'run:a3']);
    });

    it('two same-provider accounts sleep exactly once, between them (first account is never staggered)', async () => {
      const trace: string[] = [];
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [
          makeInput({ ynabAccountId: 'a1', provider: 'max', itemName: 'Max-A' }),
          makeInput({ ynabAccountId: 'a2', provider: 'max', itemName: 'Max-B' }),
        ],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          trace.push(`sleep:${ms}`);
          return Promise.resolve();
        },
        runAccount: (input, accountDeps, onEvent) => {
          trace.push(`run:${input.ynabAccountId}`);
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(trace).toEqual(['run:a1', 'sleep:45000', 'run:a2']);
    });

    it('different-provider accounts back to back never sleep', async () => {
      const sleepCalls: number[] = [];
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [
          makeInput({ ynabAccountId: 'a1', provider: 'max' }),
          makeInput({ ynabAccountId: 'a2', provider: 'visaCal' }),
        ],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
        runAccount: stubRunAccount,
      });

      await runSyncJob(spec, deps, () => {});

      expect(sleepCalls).toEqual([]);
    });

    it('staggerMs 0 never sleeps, even for same-provider accounts', async () => {
      const sleepCalls: number[] = [];
      const spec = makeJobSpec({
        staggerMs: 0,
        accounts: [
          makeInput({ ynabAccountId: 'a1', provider: 'max' }),
          makeInput({ ynabAccountId: 'a2', provider: 'max' }),
        ],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
        runAccount: stubRunAccount,
      });

      await runSyncJob(spec, deps, () => {});

      expect(sleepCalls).toEqual([]);
    });

    // A long lookback splits one account into several windows, each its own bank login —
    // 12 months of Isracard is four. Those logins get the same stagger as two accounts do.
    it('betweenWindows sleeps staggerMs and resolves when not cancelled', async () => {
      const trace: string[] = [];
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [makeInput({ ynabAccountId: 'a1', provider: 'isracard' })],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          trace.push(`sleep:${ms}`);
          return Promise.resolve();
        },
        runAccount: async (input, accountDeps, onEvent) => {
          await accountDeps.betweenWindows?.();
          trace.push('after-pause');
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(trace).toEqual(['sleep:45000', 'after-pause']);
    });

    it('betweenWindows rejects when a cancel lands during the pause, so no further window is fetched', async () => {
      let cancelled = false;
      let pauseError: unknown;
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [makeInput({ ynabAccountId: 'a1', provider: 'isracard' })],
      });
      const deps = makeJobDeps({
        isCancelled: () => cancelled,
        sleep: () => {
          cancelled = true; // a cancel-aware sleep returns early once a signal lands
          return Promise.resolve();
        },
        runAccount: async (input, accountDeps, onEvent) => {
          pauseError = await accountDeps.betweenWindows?.().catch((e: unknown) => e);
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(pauseError).toBeInstanceOf(Error);
      expect((pauseError as Error).message).toBe('Cancelled before this account finished');
    });

    it('staggerMs 0: betweenWindows never sleeps', async () => {
      const sleepCalls: number[] = [];
      const spec = makeJobSpec({
        staggerMs: 0,
        accounts: [makeInput({ ynabAccountId: 'a1', provider: 'isracard' })],
      });
      const deps = makeJobDeps({
        sleep: (ms) => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
        runAccount: async (input, accountDeps, onEvent) => {
          await accountDeps.betweenWindows?.();
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(sleepCalls).toEqual([]);
    });
  });

  describe('deps wiring', () => {
    it('the injected clock is read once and the same value reaches every account', async () => {
      const seenNow: Array<number | undefined> = [];
      let nowCalls = 0;
      const spec = makeJobSpec({
        accounts: [
          makeInput({ ynabAccountId: 'a1', provider: 'max' }),
          makeInput({ ynabAccountId: 'a2', provider: 'visaCal' }),
        ],
      });
      const deps = makeJobDeps({
        now: () => {
          nowCalls += 1;
          return NOW;
        },
        runAccount: (input, accountDeps, onEvent) => {
          seenNow.push(accountDeps.now);
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(seenNow).toEqual([NOW, NOW]);
      expect(nowCalls).toBe(1); // read ONCE for the whole run, not once per account
    });

    it('getYnabTransactions threads budgetId + accountId, and writeSession threads sessionsDir', async () => {
      const getTransactionsCalls: Array<
        [string, { accountId?: string; sinceDate?: string } | undefined]
      > = [];
      const writeSessionCalls: Array<[SyncSession, string | undefined]> = [];
      let captured: AccountSyncDeps | undefined;
      const spec = makeJobSpec({
        budgetId: 'budget-xyz',
        sessionsDir: '/data/sessions-xyz',
        accounts: [makeInput({ ynabAccountId: 'acct-1', provider: 'max' })],
      });
      const deps = makeJobDeps({
        ynab: makeYnabPort({
          getTransactions: (budgetId, options) => {
            getTransactionsCalls.push([budgetId, options]);
            return Promise.resolve({ transactions: [] });
          },
        }),
        writeSession: (session, sessionsDir) => {
          writeSessionCalls.push([session, sessionsDir]);
          return Promise.resolve(`/tmp/${session.id}.json`);
        },
        runAccount: (input, accountDeps, onEvent) => {
          captured = accountDeps;
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});
      // getYnabTransactions/writeSession are exercised directly here, as `runAccountSync`
      // itself would — proving the exact args `runSyncJob` threads through, independent of
      // when/whether the real routine happens to call them.
      await captured!.getYnabTransactions(makeInput({ ynabAccountId: 'acct-1' }), '2026-02-15');
      await captured!.writeSession(makeFullSession({ id: 'sess-wiring' }));

      // getTransactionsCalls[0] is the once-per-run history fetch (no accountId); the
      // per-account call is the one we just triggered above.
      expect(getTransactionsCalls).toContainEqual([
        'budget-xyz',
        { accountId: 'acct-1', sinceDate: '2026-02-15' },
      ]);
      expect(writeSessionCalls).toContainEqual([
        expect.objectContaining({ id: 'sess-wiring' }),
        '/data/sessions-xyz',
      ]);
    });

    it('classifyRows resolves a live-account target through transferTargets', async () => {
      let captured: AccountSyncDeps | undefined;
      const providerRules: ProviderRules = {
        providers: {
          max: {
            transferRules: [{ descriptionPattern: '^ToLive$', targetAccount: 'Live Account' }],
          },
        },
      };
      const accounts: YnabAccountRaw[] = [
        {
          id: 'live-id',
          name: 'Live Account',
          transfer_payee_id: 'live-payee-id',
          deleted: false,
          closed: false,
        },
      ];
      const spec = makeJobSpec({ accounts: [makeInput({ ynabAccountId: 'a1', provider: 'max' })] });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts }) }),
        runAccount: (input, accountDeps, onEvent) => {
          captured = accountDeps;
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});
      const rows: ProviderTransaction[] = [
        { date: '2026-03-01', amount: -10, description: 'ToLive', type: 'normal' },
        { date: '2026-03-01', amount: -20, description: 'Plain cafe', type: 'normal' },
      ];
      const resolved = captured!.classifyRows!('max', rows);

      expect(resolved).toEqual([
        {
          kind: 'transfer',
          transferPayeeId: 'live-payee-id',
          transferAccountId: 'live-id',
          transferAccountName: 'Live Account',
        },
        { kind: 'regular' },
      ]);
    });

    describe('whitespace-tolerant target names', () => {
      const runWith = async (
        targetAccount: string,
        budgetNames: string[]
      ): Promise<{ events: SyncEvent[]; captured: AccountSyncDeps | undefined }> => {
        const events: SyncEvent[] = [];
        let captured: AccountSyncDeps | undefined;
        const providerRules: ProviderRules = {
          providers: {
            max: { transferRules: [{ descriptionPattern: '^ToCard$', targetAccount }] },
          },
        };
        const accounts: YnabAccountRaw[] = budgetNames.map((name, i) => ({
          id: `id-${i}`,
          name,
          transfer_payee_id: `payee-${i}`,
          deleted: false,
          closed: false,
        }));
        const spec = makeJobSpec({
          accounts: [makeInput({ ynabAccountId: 'a1', provider: 'max' })],
        });
        const deps = makeJobDeps({
          loadProviderRules: () => Promise.resolve(providerRules),
          ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts }) }),
          runAccount: (input, accountDeps, onEvent) => {
            captured = accountDeps;
            return stubRunAccount(input, accountDeps, onEvent);
          },
        });
        await runSyncJob(spec, deps, (e) => events.push(e));
        return { events, captured };
      };
      const row: ProviderTransaction = {
        date: '2026-03-01',
        amount: -10,
        description: 'ToCard',
        type: 'normal',
      };

      it('a double space in the budget does not fail the run and the row transfers with the budget spelling', async () => {
        const { events, captured } = await runWith('Isracard - 7105 (A)', ['Isracard - 7105  (A)']);
        expect(events.some((e) => e.type === 'account-error')).toBe(false);
        expect(captured!.classifyRows!('max', [row])).toEqual([
          {
            kind: 'transfer',
            transferPayeeId: 'payee-0',
            transferAccountId: 'id-0',
            transferAccountName: 'Isracard - 7105  (A)',
          },
        ]);
      });

      it('a trailing space in the rule resolves', async () => {
        const { events } = await runWith('Isracard - 7105 (A) ', ['Isracard - 7105 (A)']);
        expect(events.some((e) => e.type === 'account-error')).toBe(false);
      });

      it('a non-breaking space in the budget resolves', async () => {
        const { events } = await runWith('Isracard - 7105 (A)', ['Isracard - 7105 (A)']);
        expect(events.some((e) => e.type === 'account-error')).toBe(false);
      });

      it('NFD against NFC Hebrew resolves', async () => {
        // U+FB2A is the presentation form of shin + shin dot: NFC maps it to the pair.
        const { events } = await runWith('קופה שׁ', ['קופה שׁ']);
        expect(events.some((e) => e.type === 'account-error')).toBe(false);
      });

      it('a real rename (suffix) still fails loud with the exact wording', async () => {
        const { events } = await runWith('Isracard - 7105 (S)', ['Isracard - 7105 (A)']);
        expect((events[0] as { message?: string }).message).toBe(
          'provider-rules: transfer target account(s) not found among open YNAB accounts: ' +
            'max transferRules → "Isracard - 7105 (S)". ' +
            'Fix the name in config/provider-rules.json, or rename the account in YNAB.'
        );
      });

      it('two open accounts that normalise alike make the target AMBIGUOUS and fail loud', async () => {
        const { events } = await runWith('Isracard - 7105 (A)', [
          'Isracard - 7105 (A)',
          'Isracard - 7105  (A)',
        ]);
        expect(events[0]).toMatchObject({
          accountId: 'a1',
          type: 'account-error',
          errorType: 'config',
        });
        const message = (events[0] as { message?: string }).message ?? '';
        expect(message).toContain('(ambiguous: more than one open YNAB account has this name)');
        expect(message).toContain('rename one in YNAB so the names differ');
      });
    });

    it('a rule targeting a deleted/closed account FAILS the run up front (transferTargets excludes them)', async () => {
      // Deleted/closed accounts are excluded from transferTargets, and since the
      // fail-loud target validation a rule pointing at one no longer degrades
      // per-row — every account of THAT provider (here the only provider in the
      // job) fails before it syncs, naming the rule. (This is how a stale/closed
      // target surfaces to the USER instead of a stderr diagnostic nobody sees;
      // the dead דיסקונט seed rule was removed for exactly this reason. Since
      // A provider not present in the job is unaffected — see the
      // "unresolved target" tests below.)
      const events: SyncEvent[] = [];
      let runAccountCalls = 0;
      const providerRules: ProviderRules = {
        providers: {
          max: {
            transferRules: [
              { descriptionPattern: '^ToLive$', targetAccount: 'Live Account' },
              { descriptionPattern: '^ToDeleted$', targetAccount: 'Deleted Account' },
              { descriptionPattern: '^ToClosed$', targetAccount: 'Closed Account' },
            ],
          },
        },
      };
      const accounts: YnabAccountRaw[] = [
        {
          id: 'live-id',
          name: 'Live Account',
          transfer_payee_id: 'live-payee-id',
          deleted: false,
          closed: false,
        },
        {
          id: 'deleted-id',
          name: 'Deleted Account',
          transfer_payee_id: 'deleted-payee-id',
          deleted: true,
          closed: true, // deleted wins: a deleted account is gone, not "closed"
        },
        {
          id: 'closed-id',
          name: 'Closed Account',
          transfer_payee_id: 'closed-payee-id',
          deleted: false,
          closed: true,
        },
      ];
      const spec = makeJobSpec({ accounts: [makeInput({ ynabAccountId: 'a1', provider: 'max' })] });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts }) }),
        runAccount: (input, accountDeps, onEvent) => {
          runAccountCalls += 1;
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, (e) => events.push(e));

      expect(runAccountCalls).toBe(0);
      expect(events).toHaveLength(2); // one account-error per spec account + all-done
      expect(events[0]).toMatchObject({
        accountId: 'a1',
        type: 'account-error',
        errorType: 'config',
      });
      const message = (events[0] as { message?: string }).message ?? '';
      expect(message).not.toContain('Live Account'); // resolvable targets are not named
      // A deleted target keeps the plain wording; a closed one is marked, and the advice
      // covers both states (mixed).
      expect(message).toBe(
        'provider-rules: transfer target account(s) not found among open YNAB accounts: ' +
          'max transferRules → "Deleted Account"; max transferRules → "Closed Account" (closed in YNAB). ' +
          'Fix the name in config/provider-rules.json, or rename the account in YNAB. ' +
          'A target marked (closed in YNAB) needs its rule removed or retargeted instead, or the account reopened.'
      );
      expect(events[1]).toMatchObject({ accountId: '', type: 'all-done' });
    });

    it('when every unresolved target is a CLOSED account, the advice is remove/retarget/reopen — never "rename"', async () => {
      // The 2026-11 incident: the owner closed "Max - 7101 (A)" and "VISA - 7102 (A)", and the
      // message said "… or rename the account in YNAB", sending them after a rename that never
      // happened.
      const events: SyncEvent[] = [];
      const providerRules: ProviderRules = {
        providers: {
          hapoalim: {
            transferRules: [{ descriptionPattern: '^X$', targetAccount: 'Closed Card (A)' }],
          },
        },
      };
      const accounts: YnabAccountRaw[] = [
        {
          id: 'closed-id',
          name: 'Closed Card (A)',
          transfer_payee_id: 'closed-payee-id',
          deleted: false,
          closed: true,
        },
      ];
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts }) }),
        runAccount: () => Promise.reject(new Error('must not run')),
      });

      await runSyncJob(
        makeJobSpec({ accounts: [makeInput({ ynabAccountId: 'a1', provider: 'hapoalim' })] }),
        deps,
        (e) => events.push(e)
      );

      expect((events[0] as { message?: string }).message).toBe(
        'provider-rules: transfer target account(s) not found among open YNAB accounts: ' +
          'hapoalim transferRules → "Closed Card (A)" (closed in YNAB). ' +
          'Remove or retarget the rule in config/provider-rules.json, or reopen the account in YNAB.'
      );
    });

    it("an unresolved target fails ONLY that provider's accounts — the other provider in the job still syncs", async () => {
      const events: SyncEvent[] = [];
      const runAccountCalls: string[] = [];
      const providerRules: ProviderRules = {
        providers: {
          max: { transferRules: [{ descriptionPattern: '^X$', targetAccount: 'Renamed Account' }] },
          isracard: {
            transferRules: [{ descriptionPattern: '^Y$', targetAccount: 'Live Account' }],
          },
        },
      };
      const accounts: YnabAccountRaw[] = [
        {
          id: 'live-id',
          name: 'Live Account',
          transfer_payee_id: 'live-payee-id',
          deleted: false,
          closed: false,
        },
      ];
      const spec = makeJobSpec({
        accounts: [
          makeInput({ ynabAccountId: 'a-max', provider: 'max' }),
          makeInput({ ynabAccountId: 'a-isr', provider: 'isracard' }),
        ],
      });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts }) }),
        runAccount: (input, accountDeps, onEvent) => {
          runAccountCalls.push(input.ynabAccountId);
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, (e) => events.push(e));

      expect(runAccountCalls).toEqual(['a-isr']);
      expect(events[0]).toMatchObject({
        accountId: 'a-max',
        type: 'account-error',
        errorType: 'config',
      });
      // A missing (never closed) target keeps the original wording, byte for byte.
      expect((events[0] as { message?: string }).message).toBe(
        'provider-rules: transfer target account(s) not found among open YNAB accounts: max transferRules → "Renamed Account". ' +
          'Fix the name in config/provider-rules.json, or rename the account in YNAB.'
      );
      expect(events.at(-1)).toMatchObject({ accountId: '', type: 'all-done' });
      expect(events.some((e) => e.accountId === 'a-isr' && e.type === 'account-done')).toBe(true);
    });

    it('an unresolved target for a provider NOT in the job is a stderr diagnostic, never a failure', async () => {
      const events: SyncEvent[] = [];
      const diag: string[] = [];
      let runAccountCalls = 0;
      const providerRules: ProviderRules = {
        providers: {
          hapoalim: {
            transferRules: [{ descriptionPattern: '^X$', targetAccount: 'Renamed Account' }],
          },
        },
      };
      const spec = makeJobSpec({
        accounts: [makeInput({ ynabAccountId: 'a-max', provider: 'max' })],
      });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts: [] }) }),
        logDiag: (line) => diag.push(line),
        runAccount: (input, accountDeps, onEvent) => {
          runAccountCalls += 1;
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, (e) => events.push(e));

      expect(runAccountCalls).toBe(1);
      expect(events.some((e) => e.type === 'account-error')).toBe(false);
      expect(diag.some((l) => l.includes('hapoalim transferRules → "Renamed Account"'))).toBe(true);
    });

    it('a provider with several unresolved targets gets ONE message naming all of them — and no stagger sleep, since it never talks to the bank', async () => {
      const events: SyncEvent[] = [];
      const sleepCalls: number[] = [];
      const providerRules: ProviderRules = {
        providers: {
          max: {
            transferRules: [
              { descriptionPattern: '^A$', targetAccount: 'Gone One' },
              { descriptionPattern: '^B$', targetAccount: 'Gone Two' },
            ],
          },
        },
      };
      const spec = makeJobSpec({
        staggerMs: 45000,
        accounts: [
          makeInput({ ynabAccountId: 'a-max-1', provider: 'max' }),
          makeInput({ ynabAccountId: 'a-max-2', provider: 'max' }),
        ],
      });
      const deps = makeJobDeps({
        loadProviderRules: () => Promise.resolve(providerRules),
        ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts: [] }) }),
        sleep: (ms) => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
        runAccount: () => Promise.reject(new Error('must not run')),
      });

      await runSyncJob(spec, deps, (e) => events.push(e));

      const messages = events
        .filter((e) => e.type === 'account-error')
        .map((e) => (e as { message?: string }).message ?? '');
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message).toContain('max transferRules → "Gone One"');
        expect(message).toContain('max transferRules → "Gone Two"');
      }
      expect(sleepCalls).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: 'all-done' });
    });

    it('payeeCategoryMap and splitShapes are built once from the history fetch', async () => {
      let captured: AccountSyncDeps | undefined;
      const history: RawYnabTxn[] = [
        {
          id: 't1',
          date: '2026-02-01',
          amount: -50000,
          payee_name: 'Cafe X',
          memo: null,
          import_id: null,
          category_id: 'cat-dining',
          category_name: 'Dining Out',
          cleared: 'cleared',
        },
        {
          id: 't2',
          date: '2026-02-05',
          amount: -300000,
          payee_name: 'Partner',
          memo: null,
          import_id: null,
          category_id: null,
          category_name: null,
          cleared: 'cleared',
          subtransactions: [
            {
              id: 's1',
              amount: -200000,
              memo: null,
              payee_name: null,
              category_id: 'cat-phone',
              category_name: 'Phone',
              transfer_account_id: null,
            },
            {
              id: 's2',
              amount: -100000,
              memo: null,
              payee_name: null,
              category_id: 'cat-internet',
              category_name: 'Internet',
              transfer_account_id: null,
            },
          ],
        },
      ];
      const spec = makeJobSpec({ accounts: [makeInput({ ynabAccountId: 'a1', provider: 'max' })] });
      const deps = makeJobDeps({
        ynab: makeYnabPort({ getTransactions: () => Promise.resolve({ transactions: history }) }),
        runAccount: (input, accountDeps, onEvent) => {
          captured = accountDeps;
          return stubRunAccount(input, accountDeps, onEvent);
        },
      });

      await runSyncJob(spec, deps, () => {});

      expect(captured!.payeeCategoryMap.get(normalizePayeeName('Cafe X'))).toMatchObject({
        categoryId: 'cat-dining',
        categoryName: 'Dining Out',
      });
      expect(captured!.splitShapes.get(normalizePayeeName('Partner'))).toMatchObject({
        total: -300000,
        lines: [
          { categoryId: 'cat-phone', categoryName: 'Phone', amount: -200000, memo: null },
          { categoryId: 'cat-internet', categoryName: 'Internet', amount: -100000, memo: null },
        ],
      });
    });
  });

  it('unresolvable target: the fail-loud message is redacted (a secret in a target name never leaks)', async () => {
    // The validation message interpolates config-provided target names into an event
    // the CLIENT sees — it must go through redact() like every other emitted message.
    registerSecretValues(['SUPERSECRETACCT9']);
    const events: SyncEvent[] = [];
    let runAccountCalls = 0;
    const providerRules: ProviderRules = {
      providers: {
        max: {
          transferRules: [
            { descriptionPattern: '^ToGhost$', targetAccount: 'Ghost-SUPERSECRETACCT9' },
          ],
        },
      },
    };
    const spec = makeJobSpec({ accounts: [makeInput({ ynabAccountId: 'a1', provider: 'max' })] });
    const deps = makeJobDeps({
      loadProviderRules: () => Promise.resolve(providerRules),
      runAccount: (input, accountDeps, onEvent) => {
        runAccountCalls += 1;
        return stubRunAccount(input, accountDeps, onEvent);
      },
    });

    await runSyncJob(spec, deps, (e) => events.push(e));

    expect(runAccountCalls).toBe(0);
    expect(events[0]).toMatchObject({ accountId: 'a1', type: 'account-error' });
    const message = (events[0] as { message?: string }).message ?? '';
    expect(message).not.toContain('SUPERSECRETACCT9');
    expect(message).toContain('max transferRules → "Ghost-[redacted]"');
    expect(events[events.length - 1]).toMatchObject({ type: 'all-done' });
  });

  it('end-to-end with the real runAccountSync: one headless account, one fetched transaction, full event sequence, one session written', async () => {
    const events: SyncEvent[] = [];
    const written: SyncSession[] = [];
    const spec = makeJobSpec({
      accounts: [
        {
          ynabAccountId: 'acct-e2e',
          ynabAccountName: 'Max - 7101',
          provider: 'max',
          startDate: '2026-05-01',
        },
      ],
    });
    const deps = makeJobDeps({
      scraperFor: () => ({
        fetchTransactions: () =>
          Promise.resolve({
            success: true,
            accounts: [
              {
                accountNumber: '1234',
                txns: [
                  {
                    type: 'normal',
                    date: '2026-05-10T10:00:00.000Z',
                    processedDate: '2026-05-10T10:00:00.000Z',
                    originalAmount: -42.5,
                    originalCurrency: 'ILS',
                    chargedAmount: -42.5,
                    description: 'Test Shop',
                    status: 'completed',
                  },
                ],
              },
            ],
          }),
      }),
      writeSession: (session) => {
        written.push(session);
        return Promise.resolve(`/tmp/${session.id}.json`);
      },
      // `runAccount` deliberately left unset — this exercises the REAL
      // `runAccountSync`, the behavior-preservation anchor for this extraction.
    });

    await runSyncJob(spec, deps, (e) => events.push(e));

    expect(events.map((e) => e.type)).toEqual([
      'phase',
      'phase',
      'counts',
      'phase',
      'counts',
      'phase',
      'session',
      'account-done',
      'all-done',
    ]);
    expect(written).toHaveLength(1);
    expect(written[0]!.ynabAccountId).toBe('acct-e2e');
    expect(written[0]!.provider).toBe('max');
    expect(written[0]!.stats.new).toBe(1);
    expect(written[0]!.newTransactions).toHaveLength(1);
    expect(written[0]!.newTransactions[0]!.provider.amount).toBe(-42.5);
    expect(written[0]!.newTransactions[0]!.provider.description).toBe('Test Shop');
  });

  it('emits sign-in-waiting true when an interactive login stalls, then false once it settles', async () => {
    jest.useFakeTimers();
    try {
      const events: SyncEvent[] = [];
      let capturedOnProgress: ((type: string) => void) | undefined;
      let resolveFetch: ((res: ScraperFetchResult) => void) | undefined;

      const scraper: ScraperPort = {
        fetchTransactions: (_provider, _start, _end, _itemName, onProgress) => {
          capturedOnProgress = onProgress;
          return new Promise<ScraperFetchResult>((resolve) => {
            resolveFetch = resolve;
          });
        },
      };

      const spec = makeJobSpec({
        accounts: [makeInput({ ynabAccountId: 'acct-wait', provider: 'hapoalim' })],
      });
      const deps = makeJobDeps({
        scraperFor: () => scraper,
      });

      const jobPromise = runSyncJob(spec, deps, (e) => events.push(e));

      await jest.advanceTimersByTimeAsync(0);
      expect(capturedOnProgress).toBeDefined();

      await jest.advanceTimersByTimeAsync(SIGN_IN_WAIT_THRESHOLD_MS);

      expect(events).toContainEqual({
        v: 1,
        accountId: 'acct-wait',
        type: 'sign-in-waiting',
        signInWaiting: true,
      });

      capturedOnProgress!('LOGIN_SUCCESS');
      resolveFetch!({
        success: true,
        accounts: [{ accountNumber: '1234', txns: [] }],
      });
      await jobPromise;

      const waitingEvents = events.filter((e) => e.type === 'sign-in-waiting');
      expect(waitingEvents).toEqual([
        { v: 1, accountId: 'acct-wait', type: 'sign-in-waiting', signInWaiting: true },
        { v: 1, accountId: 'acct-wait', type: 'sign-in-waiting', signInWaiting: false },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('prepareJobSpec ride-along: missing banks', () => {
  it('missing banks throws AND registers nothing, so redact leaves a later secret untouched', () => {
    const raw = JSON.stringify({ credentials: { ynabAccessToken: 'SENTINEL_TOKEN' } });

    expect(() => prepareJobSpec(raw)).toThrow(
      'invalid JobSpec: credentials.banks must be an object'
    );
    expect(redact('leaked hunter22 here')).toContain('hunter22');
  });
});

// ---------------------------------------------------------------------------
// A check job: the same worker, lanes and sign-ins, but it reads and compares, never writes a
// session or anything to YNAB.
// ---------------------------------------------------------------------------

describe('runSyncJob: a check job', () => {
  const CHECKS_DIR = '/tmp/checks';
  const card = (
    id: string,
    number: string,
    over: Partial<AccountSyncInput> = {}
  ): AccountSyncInput =>
    makeInput({
      ynabAccountId: id,
      ynabAccountName: id,
      provider: 'isracard',
      itemName: 'Isracard-A',
      providerAccountNumber: number,
      startDate: '2026-05-01',
      ...over,
    });
  const ynabAccount = (id: string): YnabAccountRaw & { cleared_balance: number } => ({
    id,
    name: id,
    transfer_payee_id: `tp-${id}`,
    deleted: false,
    closed: false,
    cleared_balance: 5_000,
  });
  const okLogin = (
    cards: Array<{ n: string; balance?: number; txns?: number }>
  ): ScraperFetchResult => ({
    success: true,
    accounts: cards.map((c) => ({
      accountNumber: c.n,
      ...(c.balance !== undefined ? { balance: c.balance } : {}),
      txns: Array.from({ length: c.txns ?? 0 }, (_, i) =>
        scrapedTxn({ description: `Shop ${i}`, identifier: `id${i}`, chargedAmount: -(i + 1) })
      ),
    })),
  });

  async function runCheck(
    accounts: AccountSyncInput[],
    bank: ScraperPort,
    over: Partial<SyncJobDeps> = {},
    staggerMs = 0
  ): Promise<{
    events: SyncEvent[];
    checks: ReconcileCheck[];
    sessions: SyncSession[];
    sleeps: number[];
    diag: string[];
    ynabCalls: { accountId?: string | undefined; sinceDate?: string | undefined }[];
    reads: string[];
  }> {
    const events: SyncEvent[] = [];
    const checks: ReconcileCheck[] = [];
    const sessions: SyncSession[] = [];
    const ynabCalls: { accountId?: string | undefined; sinceDate?: string | undefined }[] = [];
    const reads: string[] = [];
    const sleeps: number[] = [];
    const diag: string[] = [];
    await runSyncJob(
      makeJobSpec({ kind: 'check', checksDir: CHECKS_DIR, accounts, staggerMs }),
      makeJobDeps({
        scraperFor: () => bank,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        logDiag: (line) => diag.push(line),
        ynab: makeYnabPort({
          getAccounts: () =>
            Promise.resolve({ accounts: accounts.map((a) => ynabAccount(a.ynabAccountId)) }),
          getTransactions: (_b, o) => {
            ynabCalls.push({ accountId: o?.accountId, sinceDate: o?.sinceDate });
            return Promise.resolve({ transactions: [] });
          },
          getCategories: () => {
            reads.push('categories');
            return Promise.resolve({ category_groups: [] });
          },
          getPayees: () => {
            reads.push('payees');
            return Promise.resolve({ payees: [] });
          },
        }),
        loadAliasStore: () => {
          reads.push('aliases');
          return Promise.resolve({ aliases: {} });
        },
        writeSession: (s) => {
          sessions.push(s);
          return Promise.resolve('/tmp/x.json');
        },
        writeCheck: (c, dir) => {
          expect(dir).toBe(CHECKS_DIR);
          checks.push(c);
          return Promise.resolve();
        },
        ...over,
      }),
      (e) => events.push(e)
    );
    return { events, checks, sessions, sleeps, diag, ynabCalls, reads };
  }

  it('a check job writes one check per account and no session', async () => {
    const bank = scriptedScraper([
      okLogin([
        { n: '7101', balance: -1234.5600000001, txns: 1 },
        { n: '7102', balance: 10 },
      ]),
    ]);
    const bankCard = (id: string, number: string): AccountSyncInput =>
      card(id, number, { provider: 'hapoalim', itemName: 'Hapoalim' });
    const r = await runCheck([bankCard('A1', '7101'), bankCard('A2', '7102')], bank);

    expect(r.sessions).toEqual([]);
    expect(r.checks.map((c) => c.ynabAccountId)).toEqual(['A1', 'A2']);
    expect(itemAt(r.checks, 0).providerBalanceMilli).toBe(toMilliunits(-1234.5600000001));
    expect(itemAt(r.checks, 0).providerBalanceMilli).toBe(-1_234_560);
    expect(itemAt(r.checks, 0).ynabClearedAtCheck).toBe(5_000);
    expect(itemAt(r.checks, 1).providerBalanceMilli).toBe(10_000);
    expect(r.events.at(-1)).toMatchObject({ type: 'all-done' });
  });

  it('a check job reads no budget history', async () => {
    const bank = scriptedScraper([okLogin([{ n: '7101', balance: 1 }])]);
    const r = await runCheck([card('A1', '7101')], bank);

    expect(r.ynabCalls.length).toBeGreaterThan(0);
    expect(r.ynabCalls.every((c) => c.accountId === 'A1')).toBe(true);
    expect(r.reads).toEqual([]);
  });

  it('a check job fetches one window even from an old start, and takes its balance', async () => {
    const bank = scriptedScraper([
      okLogin([{ n: '7101', balance: 111 }]),
      okLogin([{ n: '7101', balance: 222 }]),
    ]);
    // 2026-01-01 .. 2026-05-31 would be two 3-month windows; the clamp keeps only the newest.
    const r = await runCheck(
      [card('A1', '7101', { provider: 'hapoalim', startDate: '2026-01-01', maxMonths: 3 })],
      bank
    );

    expect(bank.logins).toHaveLength(1);
    expect(itemAt(r.checks, 0).providerBalanceMilli).toBe(111_000);
    expect(itemAt(r.checks, 0).window).toEqual({ start: '2026-03-01', end: '2026-05-31' });
  });

  describe.each([
    ['hapoalim', 'Hapoalim'],
    ['max', 'Max'],
    ['oneZero', 'OneZero'],
  ] as const)('a never-reconciled %s check', (provider, itemName) => {
    it('signs in once, over the provider cap', async () => {
      const bank = scriptedScraper([
        okLogin([{ n: '7101', balance: 1 }]),
        okLogin([{ n: '7101', balance: 2 }]),
        okLogin([{ n: '7101', balance: 3 }]),
        okLogin([{ n: '7101', balance: 4 }]),
      ]);
      // The job's own start: twelve months back, as the app gives every job.
      const r = await runCheck(
        [
          card('A1', '7101', {
            provider,
            itemName,
            startDate: syncLookbackStart(12, NOW),
            maxMonths: maxMonthsForProvider(provider),
          }),
        ],
        bank
      );

      expect(bank.logins).toHaveLength(1);
      const stored = itemAt(r.checks, 0);
      expect(stored.window.start).toBe(syncLookbackStart(maxMonthsForProvider(provider), NOW));
      expect(
        splitDateRange(stored.window.start, undefined, maxMonthsForProvider(provider), NOW)
      ).toHaveLength(1);
    });
  });

  it('a check job on a bill-basis card keeps every row; on a bank or Max it does not', async () => {
    const seen: Array<{ keepAllRows?: boolean } | undefined> = [];
    const bank: ScraperPort = {
      fetchTransactions: (_p, _s, _e, _i, _pr, options) => {
        seen.push(options);
        return Promise.resolve(okLogin([{ n: '7101', balance: 1 }]));
      },
    };
    for (const provider of ['isracard', 'amex', 'visaCal', 'max', 'hapoalim'] as const) {
      await runCheck([card('A1', '7101', { provider, itemName: 'X' })], bank);
    }

    expect(seen).toEqual([
      { keepAllRows: true },
      { keepAllRows: true },
      { keepAllRows: true },
      undefined,
      undefined,
    ]);
  });

  it("a check job stores a bill-basis card's rows with their billingDate", async () => {
    const bank = scriptedScraper([
      {
        success: true,
        accounts: [
          {
            accountNumber: '7101',
            balance: 1,
            txns: [scrapedTxn({ processedDate: '2026-05-31T21:00:00.000Z' })],
          },
        ],
      },
    ]);
    const r = await runCheck([card('A1', '7101')], bank);

    expect(itemAt(itemAt(r.checks, 0).source?.rows ?? [], 0).billingDate).toBe('2026-06-01');
  });

  it("a check job's window for a bill-basis card starts on the first of the previous month", async () => {
    const bank = scriptedScraper([okLogin([{ n: '7101', balance: 1 }])]);
    const r = await runCheck([card('A1', '7101', { startDate: '2026-01-01' })], bank, {
      ynab: makeYnabPort({
        getAccounts: () =>
          Promise.resolve({
            accounts: [{ ...ynabAccount('A1'), last_reconciled_at: '2026-05-20T09:00:00.000Z' }],
          }),
      }),
    });

    // Today is 2026-05-31: the previous month starts 2026-04-01, whatever the last reconcile,
    // and the login still signs in once.
    expect(bank.logins).toHaveLength(1);
    expect(itemAt(r.checks, 0).window).toEqual({ start: '2026-04-01', end: '2026-05-31' });
  });

  it('a check job writes a null balance when the provider gives none', async () => {
    const bank = scriptedScraper([okLogin([{ n: '7101' }])]);
    const r = await runCheck([card('A1', '7101')], bank);

    expect(itemAt(r.checks, 0).providerBalanceMilli).toBeNull();
  });

  describe('a bill-basis check (decision 0163)', () => {
    const SINCES: Array<string | undefined> = [];
    const rawTx = (over: Partial<RawYnabTxn>): RawYnabTxn => ({
      id: 'y-1',
      date: '2026-05-04',
      amount: 100_000,
      payee_name: null,
      memo: null,
      import_id: null,
      cleared: 'cleared',
      ...over,
    });
    const billLogin = (): ScraperFetchResult => ({
      success: true,
      accounts: [
        {
          accountNumber: '7101',
          txns: [],
          // 2026-05-20 Israel: charged before today (2026-05-31); nothing on it.
          bills: [{ billingDate: '2026-05-19T21:00:00.000Z', shekel: 0, dollar: 0, euro: 0 }],
          offCycleDebits: [],
        },
        {
          accountNumber: '7102',
          // Another card on the same login, with a bill dated 2026-05-03 (Israel).
          txns: [scrapedTxn({ processedDate: '2026-05-02T21:00:00.000Z', description: 'Other' })],
          bills: [],
          offCycleDebits: [],
        },
      ],
    });
    const withYnab = (transactions: RawYnabTxn[]): Partial<SyncJobDeps> => ({
      ynab: makeYnabPort({
        getAccounts: () => Promise.resolve({ accounts: [ynabAccount('A1')] }),
        getTransactions: (_b, o) => {
          SINCES.push(o?.sinceDate);
          return Promise.resolve({ transactions });
        },
      }),
    });

    beforeEach(() => {
      SINCES.length = 0;
    });

    it("reads a bill-basis account's whole YNAB history, and a bank account's from its start", async () => {
      await runCheck([card('A1', '7101')], scriptedScraper([billLogin()]), withYnab([]));
      await runCheck(
        [card('A1', '7101', { provider: 'hapoalim', itemName: 'Hapoalim' })],
        scriptedScraper([okLogin([{ n: '7101', balance: 1 }])]),
        withYnab([])
      );

      expect(SINCES[0]).toBe(YNAB_FULL_HISTORY_SINCE);
      expect(SINCES[1]).not.toBe(YNAB_FULL_HISTORY_SINCE);
      expect(SINCES[1]).toBeDefined();
    });

    it('stores the bill it compared, with the balance it implies', async () => {
      const r = await runCheck([card('A1', '7101')], scriptedScraper([billLogin()]), withYnab([]));

      expect(itemAt(r.checks, 0)).toMatchObject({
        schemaVersion: 2,
        basis: 'bill',
        bill: { billingDate: '2026-05-20', amountMilli: 0, upToMilli: 0 },
        providerBalanceMilli: 0,
      });
    });

    it('stores bill null when the card company gave no bill', async () => {
      const r = await runCheck(
        [card('A1', '7101')],
        scriptedScraper([okLogin([{ n: '7101', balance: -50 }])]),
        withYnab([])
      );

      expect(itemAt(r.checks, 0).bill).toBeNull();
      expect(itemAt(r.checks, 0).providerBalanceMilli).toBeNull();
    });

    it("gives the evaluation only the checked card's rows when the login returns two cards", async () => {
      // A cleared transfer on 2026-05-04: within three days of 2026-05-03, the other card's
      // billing date. It is a payment of the checked card's bill only if that date leaks in.
      const transfer = rawTx({ transfer_account_id: 'acct-bank' });

      const r = await runCheck(
        [card('A1', '7101')],
        scriptedScraper([billLogin()]),
        withYnab([transfer])
      );

      expect(itemAt(r.checks, 0).reconcileIds).toEqual([]);
      expect(itemAt(r.checks, 0).bill?.upToMilli).toBe(0);
    });
  });

  it('a check account with no matching card gets an empty list and a null balance', async () => {
    const bank = scriptedScraper([{ success: true, accounts: [] }]);
    const r = await runCheck([card('A1', '', { providerAccountNumber: '' })], bank);

    expect(itemAt(r.checks, 0).providerBalanceMilli).toBeNull();
    expect(itemAt(r.checks, 0).atSourceNotInYnab).toEqual([]);
  });

  it('a check account-done carries no sessionId', async () => {
    const bank = scriptedScraper([okLogin([{ n: '7101', balance: 1, txns: 2 }])]);
    const r = await runCheck([card('A1', '7101')], bank);

    const done = r.events.find((e) => e.type === 'account-done');
    expect(done).toMatchObject({ accountId: 'A1', fetched: 2 });
    expect(done).not.toHaveProperty('sessionId');
    expect(r.events.map((e) => e.type)).toEqual([
      'phase',
      'phase',
      'counts',
      'phase',
      'account-done',
      'all-done',
    ]);
  });

  it("a check job shares one login's sign-in across its cards", async () => {
    const bank = scriptedScraper([
      okLogin([
        { n: '7101', balance: 1 },
        { n: '7102', balance: 2 },
      ]),
    ]);
    const bankCard = (id: string, number: string): AccountSyncInput =>
      card(id, number, { provider: 'hapoalim', itemName: 'Hapoalim' });
    const r = await runCheck([bankCard('A1', '7101'), bankCard('A2', '7102')], bank);

    expect(bank.logins).toEqual(['hapoalim/Hapoalim']);
    expect(r.checks.map((c) => c.providerBalanceMilli)).toEqual([1_000, 2_000]);
  });

  it("a check job starts its window after the account's last reconciliation", async () => {
    const bank = scriptedScraper([okLogin([{ n: '7101', balance: 1 }])]);
    const r = await runCheck(
      [card('A1', '7101', { provider: 'hapoalim', startDate: '2026-01-01' })],
      bank,
      {
        ynab: makeYnabPort({
          getAccounts: () =>
            Promise.resolve({
              accounts: [{ ...ynabAccount('A1'), last_reconciled_at: '2026-03-10T09:00:00.000Z' }],
            }),
        }),
      }
    );

    // 2026-03-10 − 7 days, and not later than today (2026-05-31) − 30 days.
    expect(itemAt(r.checks, 0).window).toEqual({ start: '2026-03-03', end: '2026-05-31' });
  });

  it('a check job fails an account that is not in the budget, with no sign-in', async () => {
    const bank = scriptedScraper([]);
    const r = await runCheck([card('A1', '7101')], bank, {
      ynab: makeYnabPort({ getAccounts: () => Promise.resolve({ accounts: [] }) }),
    });

    expect(bank.logins).toEqual([]);
    expect(r.checks).toEqual([]);
    expect(r.events.find((e) => e.type === 'account-error')).toMatchObject({
      accountId: 'A1',
      errorType: 'config',
    });
  });

  it('a check job without somewhere to store results ends with one job-error', async () => {
    const events: SyncEvent[] = [];
    await runSyncJob(
      makeJobSpec({ kind: 'check', accounts: [card('A1', '7101')] }),
      makeJobDeps(),
      (e) => events.push(e)
    );

    expect(events.map((e) => e.type)).toEqual(['job-error']);
  });

  it('a check account whose sign-in is refused gets the classified error, once', async () => {
    const bank = scriptedScraper([
      { success: false, errorType: 'invalidPassword', errorMessage: 'bad credentials' },
    ]);
    const r = await runCheck([card('A1', '7101')], bank);

    expect(r.checks).toEqual([]);
    expect(r.events.map((e) => e.type)).toEqual(['phase', 'phase', 'account-error', 'all-done']);
    const failure = r.events.find((e) => e.type === 'account-error');
    expect(failure?.errorType).toBe('auth');
    expect(failure?.message).toContain('Sign-in failed');
  });

  it('a check account whose cleared balance YNAB did not report says so, with no sign-in', async () => {
    const bank = scriptedScraper([]);
    const r = await runCheck([card('A1', '7101')], bank, {
      ynab: makeYnabPort({
        getAccounts: () =>
          Promise.resolve({
            accounts: [
              {
                id: 'A1',
                name: 'A1',
                transfer_payee_id: 'tp',
                deleted: false,
                closed: false,
              },
            ],
          }),
      }),
    });

    expect(bank.logins).toEqual([]);
    const failure = r.events.find((e) => e.type === 'account-error');
    expect(failure?.message).toContain('cleared balance');
    expect(failure?.message).not.toContain('not found');
  });

  describe('two cards on one login with different reconciliation dates', () => {
    const accounts = (): AccountSyncInput[] => [
      card('A1', '7101', { provider: 'hapoalim', startDate: '2026-01-01', maxMonths: 3 }),
      card('A2', '7102', { provider: 'hapoalim', startDate: '2026-01-01', maxMonths: 3 }),
    ];
    const login = (balance: number): ScraperFetchResult =>
      okLogin([
        { n: '7101', balance },
        { n: '7102', balance: balance * 2 },
      ]);
    const reconciledOn = (id: string, at: string): YnabAccountRaw => ({
      ...ynabAccount(id),
      last_reconciled_at: at,
    });

    it('signs in once and gives both the earlier start', async () => {
      const bank = scriptedScraper([login(1), login(2)]);
      const r = await runCheck(accounts(), bank, {
        ynab: makeYnabPort({
          getAccounts: () =>
            Promise.resolve({
              accounts: [
                reconciledOn('A1', '2026-04-10T09:00:00.000Z'),
                reconciledOn('A2', '2026-05-20T09:00:00.000Z'),
              ],
            }),
        }),
      });

      // A1 starts 2026-04-03, A2 2026-05-01 (today − 30); both use the earlier: one window.
      expect(bank.logins).toHaveLength(1);
      expect(r.checks.map((c) => c.window.start)).toEqual(['2026-04-03', '2026-04-03']);
      expect(r.checks.map((c) => c.providerBalanceMilli)).toEqual([1_000, 2_000]);
      expect(
        r.diag.filter((l) => l.includes('reusing')).every((l) => l.startsWith('[check]'))
      ).toBe(true);
      expect(r.diag.some((l) => l.includes('reusing'))).toBe(true);
    });

    it('signs in once when one of them was reconciled long ago', async () => {
      const bank = scriptedScraper([login(1), login(2)]);
      const r = await runCheck(accounts(), bank, {
        ynab: makeYnabPort({
          getAccounts: () =>
            Promise.resolve({
              accounts: [
                reconciledOn('A1', '2026-01-10T09:00:00.000Z'),
                reconciledOn('A2', '2026-05-20T09:00:00.000Z'),
              ],
            }),
        }),
      });

      // A1 alone would start 2026-01-03; the one-window clamp (3 months) moves both to 03-01.
      expect(bank.logins).toHaveLength(1);
      expect(r.checks.map((c) => c.window)).toEqual([
        { start: '2026-03-01', end: '2026-05-31' },
        { start: '2026-03-01', end: '2026-05-31' },
      ]);
    });
  });

  it('a check job pauses before a second login on one bank', async () => {
    // Two logins on one bank (Isracard), one window each.
    const bank = scriptedScraper([
      okLogin([{ n: '7101', balance: 1 }]),
      okLogin([{ n: '8101', balance: 3 }]),
    ]);
    const r = await runCheck(
      [
        card('A1', '7101', { startDate: '2026-05-01', maxMonths: 3 }),
        card('B1', '8101', { itemName: 'Isracard-B', startDate: '2026-05-01' }),
      ],
      bank,
      {},
      45_000
    );

    expect(r.sleeps).toEqual([45_000]);
    expect(r.events.filter((e) => e.type === 'waiting')).toEqual([
      { v: 1, accountId: 'B1', type: 'waiting', waitMs: 45_000 },
    ]);
    expect(r.checks.map((c) => c.ynabAccountId)).toEqual(['A1', 'B1']);
  });
});

// ---------------------------------------------------------------------------
// The balance check a sync saves from its own sign-in: beside the session, and never changing what
// the sync does or reports.
// ---------------------------------------------------------------------------

describe('runSyncJob: the check a sync saves', () => {
  const CHECKS_DIR = '/tmp/checks';
  const account = (
    id: string,
    number: string,
    over: Partial<AccountSyncInput> = {}
  ): AccountSyncInput =>
    makeInput({
      ynabAccountId: id,
      ynabAccountName: id,
      providerAccountNumber: number,
      startDate: '2026-05-01',
      ...over,
    });
  const card = (id: string, number: string): AccountSyncInput =>
    account(id, number, { provider: 'isracard', itemName: 'Isracard-A' });
  const bankRows = (number: string): ScrapedAccount => ({
    accountNumber: number,
    balance: 1,
    txns: [scrapedTxn({ identifier: `id-${number}`, description: `Shop ${number}` })],
  });
  const login = (...numbers: string[]): ScraperFetchResult => ({
    success: true,
    accounts: numbers.map(bankRows),
  });

  interface Synced {
    events: SyncEvent[];
    logged: WorkerLogged[];
    checks: ReconcileCheck[];
    sessions: SyncSession[];
    /** Sessions and checks, in the order they were written. */
    writes: string[];
    options: unknown[];
    accountReads: number;
  }

  async function sync(
    accounts: AccountSyncInput[],
    results: ScraperFetchResult[],
    over: Partial<SyncJobDeps> = {},
    /** Null for a job that names no folder. */
    checksDir: string | null = CHECKS_DIR,
    staggerMs = 0
  ): Promise<Synced> {
    const events: SyncEvent[] = [];
    const checks: ReconcileCheck[] = [];
    const sessions: SyncSession[] = [];
    const writes: string[] = [];
    const options: unknown[] = [];
    const { log, logged } = workerLogRecorder();
    const bank = scriptedScraper(results);
    let accountReads = 0;
    await runSyncJob(
      makeJobSpec({ accounts, staggerMs, ...(checksDir !== null ? { checksDir } : {}) }),
      makeJobDeps({
        scraperFor: () => ({
          fetchTransactions: (...args) => {
            options.push(args[5]);
            return bank.fetchTransactions(...args);
          },
        }),
        log,
        ynab: makeYnabPort({
          getAccounts: () => {
            accountReads++;
            return Promise.resolve({
              accounts: accounts.map((a) => ({
                id: a.ynabAccountId,
                name: a.ynabAccountName,
                transfer_payee_id: `tp-${a.ynabAccountId}`,
                deleted: false,
                closed: false,
                cleared_balance: 5_000,
              })),
            });
          },
        }),
        writeSession: (session) => {
          sessions.push(session);
          writes.push(`session ${session.ynabAccountId}`);
          return Promise.resolve('/tmp/x.json');
        },
        writeCheck: (check, dir) => {
          expect(dir).toBe(CHECKS_DIR);
          checks.push(check);
          writes.push(`check ${check.ynabAccountId}`);
          return Promise.resolve();
        },
        ...over,
      }),
      (e) => events.push(e)
    );
    return { events, logged, checks, sessions, writes, options, accountReads };
  }

  /** The events without the session ids, which are new on every run. */
  const comparable = (events: SyncEvent[]): unknown[] =>
    events.map(({ sessionId, ...event }) => ({ ...event, hasSession: sessionId !== undefined }));

  it('a sync saves one check per account', async () => {
    const r = await sync([account('A1', '7101'), account('A2', '7102')], [login('7101', '7102')]);

    expect(r.writes).toEqual(['session A1', 'check A1', 'session A2', 'check A2']);
    expect(r.checks.map((c) => c.savedBy)).toEqual(['sync', 'sync']);
    expect(r.checks.map((c) => c.ynabClearedAtCheck)).toEqual([5_000, 5_000]);
    // Each names the session its sync wrote.
    expect(r.checks.map((c) => c.sessionId)).toEqual(r.sessions.map((s) => s.id));
    // The cleared balance comes from the accounts setup already read.
    expect(r.accountReads).toBe(1);
    expect(r.events.at(-1)).toMatchObject({ type: 'all-done' });
  });

  it('two cards on one login sign in once', async () => {
    const billed = (number: string, shekel: number): ScrapedAccount => ({
      ...bankRows(number),
      bills: [{ billingDate: '2026-06-01T21:00:00.000Z', shekel, dollar: 0, euro: 0 }],
      offCycleDebits: [],
    });
    const r = await sync(
      [card('A1', '7101'), card('A2', '7102')],
      [{ success: true, accounts: [billed('7101', 100), billed('7102', 200)] }]
    );

    expect(r.options).toEqual([{ keepAllRows: true }]);
    expect(r.checks.map((c) => c.source?.rows.map((row) => row.description))).toEqual([
      ['Shop 7101'],
      ['Shop 7102'],
    ]);
    expect(r.checks.map((c) => c.source?.bills?.map((bill) => bill.shekel))).toEqual([
      [100],
      [200],
    ]);
    expect(JSON.stringify(r.sessions)).not.toContain('billingDate');
  });

  it('a check that cannot be saved leaves the sync as it was', async () => {
    const accounts = [account('A1', '7101'), account('A2', '7102')];
    const without = await sync(accounts, [login('7101', '7102')], {}, null);
    const failure = new Error('disk full');
    const r = await sync(accounts, [login('7101', '7102')], {
      writeCheck: () => Promise.reject(failure),
    });

    expect(comparable(r.events)).toEqual(comparable(without.events));
    expect(r.sessions).toHaveLength(2);
    expect(r.logged.filter((l) => l.event !== 'worker.check_not_saved')).toEqual(without.logged);
    expect(r.logged.filter((l) => l.event === 'worker.check_not_saved')).toMatchObject(
      ['A1', 'A2'].map((accountId) => ({
        fields: { accountId, provider: 'max', error: failure, code: 'CHECK_NOT_SAVED' },
      }))
    );
  });

  it('a check that cannot be built leaves the sync as it was', async () => {
    let saved = false;
    // The rules are read again to classify the check's rows, after the session is written.
    const rules: ProviderRules = {
      get providers() {
        if (saved) throw new Error('rules gone');
        return {};
      },
    };
    const r = await sync([account('A1', '7101')], [login('7101')], {
      loadProviderRules: () => Promise.resolve(rules),
      writeSession: () => {
        saved = true;
        return Promise.resolve('/tmp/x.json');
      },
    });

    expect(r.checks).toEqual([]);
    expect(r.events.map((e) => e.type).slice(-2)).toEqual(['account-done', 'all-done']);
    expect(r.events.some((e) => e.type === 'account-error')).toBe(false);
    expect(r.logged.map((l) => l.event).filter((e) => e.startsWith('worker.'))).toEqual([
      'worker.check_not_saved',
    ]);
  });

  const notSaved = (logged: WorkerLogged[]): WorkerLogged[] =>
    logged.filter((l) => l.event === 'worker.check_not_saved');

  it('an account with no cleared balance says that no check could be made', async () => {
    const accounts = [account('A1', '7101')];
    const ynab = makeYnabPort({
      getAccounts: () =>
        Promise.resolve({
          accounts: [
            { id: 'A1', name: 'A1', transfer_payee_id: 'tp', deleted: false, closed: false },
          ],
        }),
    });
    const without = await sync(accounts, [login('7101')], { ynab }, null);
    const r = await sync(accounts, [login('7101')], { ynab });

    expect(comparable(r.events)).toEqual(comparable(without.events));
    expect(r.writes).toEqual(['session A1']);
    expect(r.logged.filter((l) => l.event !== 'worker.check_not_saved')).toEqual(without.logged);
    expect(notSaved(r.logged)).toMatchObject([
      { fields: { accountId: 'A1', provider: 'max', code: 'CHECK_NOT_SAVED' } },
    ]);
    expect(notSaved(r.logged)[0]?.fields.msg).toContain('no balance check could be made');
  });

  describe.each([
    ['a Max account', { provider: 'max' }],
    ['a card', { provider: 'isracard', itemName: 'Isracard-A' }],
  ] as const)('the bank answer for %s', (_name, over) => {
    const acct = account('A1', '', over);

    it('with no account listed keeps the earlier check, and says so', async () => {
      const r = await sync([acct], [login()]);

      expect(r.writes).toEqual(['session A1']);
      expect(notSaved(r.logged)).toHaveLength(1);
    });

    it('with an account that has a balance and no rows is a check', async () => {
      const r = await sync(
        [acct],
        [{ success: true, accounts: [{ accountNumber: '7101', balance: 1, txns: [] }] }]
      );

      expect(r.writes).toEqual(['session A1', 'check A1']);
      expect(notSaved(r.logged)).toEqual([]);
    });
  });

  describe('leaves the earlier check file as it was', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-check-'));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const noBalance: ScraperFetchResult = {
      success: true,
      accounts: [{ accountNumber: '7101', txns: [scrapedTxn({ identifier: 'id-7101' })] }],
    };
    it.each([
      ['a bank that gave no balance', { provider: 'hapoalim' as const }, noBalance],
      ['Max, which gave no balance', { provider: 'max' as const }, noBalance],
      [
        'a card whose sign-in listed no card, so no bills',
        { provider: 'isracard' as const, itemName: 'Isracard-A' },
        login(),
      ],
    ])('for %s', async (_name, over, answer) => {
      const earlier = reconcileCheck({ ynabAccountId: 'A1', provider: over.provider });
      await writeReconcileCheck(earlier, dir);
      const acct = account('A1', '', over);
      const without = await sync([acct], [answer], {}, null);
      const r = await sync([acct], [answer], {
        writeCheck: (check) => writeReconcileCheck(check, dir),
      });

      expect(await readReconcileCheck(dir, 'A1')).toEqual(earlier);
      expect(r.sessions).toHaveLength(1);
      expect(comparable(r.events)).toEqual(comparable(without.events));
      expect(notSaved(r.logged)).toMatchObject([
        { fields: { accountId: 'A1', provider: over.provider, code: 'CHECK_NOT_SAVED' } },
      ]);
    });
  });

  it('saves no check from a retry of missing dates, whose capture has holes', async () => {
    const missing = [{ start: '2026-04-01', end: '2026-05-31' }];
    const writeCheck = jest.fn(() => Promise.resolve());
    const r = await sync(
      [
        account('A1', '7101', {
          startDate: '2026-01-01',
          windows: missing,
          priorSessionId: 'prior',
        }),
      ],
      [login('7101')],
      {
        writeCheck,
        loadPriorSession: async () => ({
          status: 'ok',
          session: sessionOf({
            id: 'prior',
            provider: 'max',
            ynabAccountId: 'A1',
            partialSync: {
              source: { providerAccountNumber: '7101' },
              succeededWindows: [{ start: '2026-01-01', end: '2026-03-31' }],
              missingWindows: missing,
              fetchedRows: [],
            },
          }),
        }),
      }
    );

    expect(r.sessions).toHaveLength(1);
    expect(writeCheck).not.toHaveBeenCalled();
    expect(r.logged.some((l) => l.event === 'worker.check_not_saved')).toBe(false);
  });

  describe('keeps the earlier check', () => {
    it.each([
      [
        'of an account that failed',
        account('A1', '7101'),
        [{ success: false, errorType: 'invalidPassword', errorMessage: 'no' }],
        {},
      ],
      [
        'of an account whose session could not be written',
        account('A1', '7101'),
        [login('7101')],
        { writeSession: () => Promise.reject(new Error('disk full')) },
      ],
      [
        'of an account with nothing in range',
        account('A1', '7101', { startDate: '2027-01-01' }),
        [],
        {},
      ],
      [
        'of a partly synced account (one window fails, another succeeds)',
        account('A1', '7101', { startDate: '2026-01-01', maxMonths: 3 }),
        [login('7101'), { success: false, errorType: 'GENERIC', errorMessage: 'timed out' }],
        {},
      ],
    ] as const)('%s', async (_name, acct, results, over) => {
      const writeCheck = jest.fn(() => Promise.resolve());
      const r = await sync([acct], [...results], { ...over, writeCheck });

      expect(writeCheck).not.toHaveBeenCalled();
      expect(r.logged.some((l) => l.event === 'worker.check_not_saved')).toBe(false);
    });
  });

  it('of an account cancelled at the pause between two windows', async () => {
    let cancelled = false;
    const r = await sync(
      // Five months at three a request: two windows.
      [account('A1', '7101', { startDate: '2026-01-01', maxMonths: 3 })],
      [login('7101')],
      {
        isCancelled: () => cancelled,
        sleep: () => {
          cancelled = true;
          return Promise.resolve();
        },
      },
      CHECKS_DIR,
      45_000
    );

    expect(r.options).toHaveLength(1);
    expect(r.writes).toEqual([]);
    expect(notSaved(r.logged)).toEqual([]);
  });

  it('of an account refused before any sign-in for a rule target', async () => {
    const r = await sync([account('A1', '7101')], [], {
      loadProviderRules: () =>
        Promise.resolve({
          providers: {
            max: { transferRules: [{ descriptionPattern: '^X$', targetAccount: 'No Such' }] },
          },
        }),
    });

    expect(r.events.find((e) => e.type === 'account-error')?.errorType).toBe('config');
    expect(r.options).toEqual([]);
    expect(r.writes).toEqual([]);
    expect(notSaved(r.logged)).toEqual([]);
  });

  it.each([
    ['no folder', {}, null],
    ['no way to write', { writeCheck: undefined }, CHECKS_DIR],
  ] as const)(
    'a sync with nowhere to store checks (%s) fetches as before',
    async (_n, over, dir) => {
      const r = await sync(
        [card('A1', '7101')],
        [login('7101')],
        over as Partial<SyncJobDeps>,
        dir
      );

      expect(r.options).toEqual([undefined]);
      expect(r.checks).toEqual([]);
      expect(r.sessions).toHaveLength(1);
    }
  );
});

describe('runSyncJob — original currency/amount, instalments, and detailsInMemo wiring', () => {
  it('forwards foreign currency, instalments, chargedCurrency, and loadPreferences into the written session', async () => {
    const written: SyncSession[] = [];
    const usdTxn = scrapedTxn({
      date: '2026-05-15T00:00:00.000Z',
      chargedAmount: -148,
      chargedCurrency: 'ILS',
      originalAmount: -40,
      originalCurrency: 'USD',
      description: 'Foreign Shop',
      type: 'installments',
      installments: { number: 4, total: 12 },
    });
    const sameCurrencyTxn = scrapedTxn({
      date: '2026-05-16T00:00:00.000Z',
      chargedAmount: -25,
      chargedCurrency: 'USD',
      originalAmount: -25,
      originalCurrency: 'USD',
      description: 'Same Currency Shop',
    });

    const scraper = scriptedScraper([
      {
        success: true,
        accounts: [{ accountNumber: '7101', txns: [usdTxn, sameCurrencyTxn] }],
      },
    ]);

    const acct = makeInput({ provider: 'max', providerAccountNumber: '7101' });
    const deps = makeJobDeps({
      scraperFor: () => scraper,
      ynab: makeYnabPort({
        getAccounts: () =>
          Promise.resolve({
            accounts: [
              {
                id: acct.ynabAccountId,
                name: acct.ynabAccountName,
                transfer_payee_id: 'tp-1',
                cleared_balance: 0,
                deleted: false,
                closed: false,
              },
            ],
          }),
      }),
      loadPreferences: () => Promise.resolve({ detailsInMemo: true }),
      writeSession: (s) => {
        written.push(s);
        return Promise.resolve(`sessions/${s.id}.json`);
      },
    });

    await runSyncJob(makeJobSpec({ accounts: [acct] }), deps, () => {});

    expect(written).toHaveLength(1);
    const session = itemAt(written, 0);
    const foreign = session.newTransactions.find((r) => r.provider.description === 'Foreign Shop');
    const same = session.newTransactions.find(
      (r) => r.provider.description === 'Same Currency Shop'
    );

    expect(foreign).toBeDefined();
    expect(foreign?.provider.originalAmount).toBe(-40);
    expect(foreign?.provider.originalCurrency).toBe('USD');
    expect(foreign?.provider.installments).toEqual({ number: 4, total: 12 });
    expect(foreign?.memo).toBe('USD 40.00 · 4 of 12');

    expect(same).toBeDefined();
    expect(same?.provider.originalAmount).toBeUndefined();
    expect(same?.provider.originalCurrency).toBeUndefined();
  });
});
