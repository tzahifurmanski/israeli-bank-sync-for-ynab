/**
 * Tests for the Israeli Banks MCP server's tool layer (tools.ts).
 *
 * `tools.ts` imports `ScraperClient` (for the `israeli_banks_list_providers`
 * static-method calls), and `scraper-client.ts` imports `child_process` and
 * `israeli-bank-scrapers` at module scope. So — same as scraper-client.test.ts —
 * those two modules are mocked BEFORE `tools.ts` is imported, and `tools.ts`
 * itself is imported dynamically (top-level await) after the mocks are wired
 * up. A plain static `import './tools.js'` at the top of this file would run
 * before `jest.unstable_mockModule` takes effect and pull in the real
 * `israeli-bank-scrapers` package.
 */

import { jest, describe, it, expect } from '@jest/globals';
import type { ProviderType, ScraperResult } from './types.js';

const mockExecSync = jest.fn<(cmd: string, options: unknown) => string>();
const mockExecFileSync = jest.fn<(file: string, args: string[], options: unknown) => string>();
const mockScrape = jest.fn();
const mockCreateScraper = jest.fn(() => ({ scrape: mockScrape }));

jest.unstable_mockModule('child_process', () => ({
  execSync: mockExecSync,
  execFileSync: mockExecFileSync,
}));

jest.unstable_mockModule('israeli-bank-scrapers', () => ({
  createScraper: mockCreateScraper,
  CompanyTypes: {
    hapoalim: 'hapoalim',
    leumi: 'leumi',
    discount: 'discount',
    mercantile: 'mercantile',
    mizrahi: 'mizrahi',
    otsarHahayal: 'otsarHahayal',
    beinleumi: 'beinleumi',
    union: 'union',
    visaCal: 'visaCal',
    max: 'max',
    isracard: 'isracard',
    amex: 'amex',
    oneZero: 'oneZero',
    massad: 'massad',
    yahav: 'yahav',
    behatsdaa: 'behatsdaa',
    beyahadBishvilha: 'beyahadBishvilha',
  },
}));

// Import after mocking
const { TOOLS, parseDate, parseEndDate, handleToolCall } = await import('./tools.js');

/** Expected credential fields per provider — hardcoded copy of types.ts's CREDENTIAL_FIELDS. */
const EXPECTED_PROVIDER_INFO = [
  { provider: 'hapoalim', credentialFields: ['userCode', 'password'] },
  { provider: 'leumi', credentialFields: ['username', 'password'] },
  { provider: 'discount', credentialFields: ['id', 'password', 'num'] },
  { provider: 'mercantile', credentialFields: ['id', 'password', 'num'] },
  { provider: 'mizrahi', credentialFields: ['username', 'password'] },
  { provider: 'otsarHahayal', credentialFields: ['username', 'password'] },
  { provider: 'beinleumi', credentialFields: ['username', 'password'] },
  { provider: 'union', credentialFields: ['username', 'password'] },
  { provider: 'visaCal', credentialFields: ['username', 'password'] },
  { provider: 'max', credentialFields: ['username', 'password'] },
  { provider: 'isracard', credentialFields: ['id', 'card6Digits', 'password'] },
  { provider: 'amex', credentialFields: ['id', 'card6Digits', 'password'] },
  { provider: 'oneZero', credentialFields: ['email', 'password', 'otpLongTermToken'] },
  { provider: 'massad', credentialFields: ['username', 'password'] },
  { provider: 'yahav', credentialFields: ['username', 'password', 'nationalID'] },
  { provider: 'behatsdaa', credentialFields: ['id', 'password'] },
  { provider: 'beyahadBishvilha', credentialFields: ['id', 'password'] },
];

interface RecordedCall {
  provider: ProviderType;
  startDate: Date;
  endDate: Date | undefined;
  itemName: string | undefined;
}

type FetchTransactionsFn = (
  provider: ProviderType,
  startDate: Date,
  endDate?: Date,
  itemName?: string
) => Promise<ScraperResult>;

/** Hand-rolled stub satisfying `FetchTransactionsClient` — records every call it receives. */
function createStubClient(handler: (call: RecordedCall) => Promise<ScraperResult>): {
  calls: RecordedCall[];
  client: { fetchTransactions: FetchTransactionsFn };
} {
  const calls: RecordedCall[] = [];
  const fetchTransactions: FetchTransactionsFn = async (provider, startDate, endDate, itemName) => {
    const call: RecordedCall = { provider, startDate, endDate, itemName };
    calls.push(call);
    return handler(call);
  };
  return { calls, client: { fetchTransactions } };
}

/** Hand-rolled stub whose fetchTransactions always throws. */
function createThrowingStubClient(error: unknown): { fetchTransactions: () => Promise<never> } {
  return {
    fetchTransactions: () => {
      throw error;
    },
  };
}

describe('TOOLS', () => {
  it('exposes exactly the two tool names', () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      'israeli_banks_list_providers',
      'israeli_banks_fetch_transactions',
    ]);
  });

  it('requires provider and startDate on the fetch-transactions tool', () => {
    const fetchTool = TOOLS.find((tool) => tool.name === 'israeli_banks_fetch_transactions');
    expect(fetchTool?.inputSchema.required).toEqual(['provider', 'startDate']);
  });

  it('annotates every tool with a title and explicit read-only and open-world hints', () => {
    for (const tool of TOOLS) {
      expect(typeof tool.annotations?.title).toBe('string');
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations?.openWorldHint).toBe('boolean');
    }
  });

  it('marks the provider list read-only and closed-world', () => {
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t.annotations]));
    expect(byName.israeli_banks_list_providers).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it('marks the fetch not read-only (a real sign-in), not destructive, open-world (DECISIONS #148)', () => {
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t.annotations]));
    expect(byName.israeli_banks_fetch_transactions).toEqual({
      title: 'Fetch bank transactions (real sign-in)',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  });

  it('says in the fetch description why it is not read-only', () => {
    const fetchTool = TOOLS.find((tool) => tool.name === 'israeli_banks_fetch_transactions');
    expect(fetchTool?.description).toContain('each call is a real sign-in');
    expect(fetchTool?.description).toContain('Not read-only');
    for (const effect of ['SMS', 'lock', 'IP']) {
      expect([effect, fetchTool?.description?.includes(effect)]).toEqual([effect, true]);
    }
  });

  // The app syncs fewer providers than the library knows (DECISIONS #147): the list tool must
  // not read as what the app supports.
  it('says the list is the scraper library’s, not what the standalone app syncs', () => {
    const listTool = TOOLS.find((tool) => tool.name === 'israeli_banks_list_providers');
    expect(listTool?.description).toContain('israeli-bank-scrapers library');
    expect(listTool?.description).toContain('the standalone app syncs only some of them');
    expect(listTool?.description).not.toMatch(/all supported/i);
    expect(listTool?.annotations?.title).toBe('List the scraper library’s providers');
  });
});

describe('parseDate / parseEndDate — Israel wall-clock bounds', () => {
  it('parses a valid YYYY-MM-DD string as the START of that Israel day (winter, +2h)', () => {
    expect(parseDate('2024-01-15').toISOString()).toBe('2024-01-14T22:00:00.000Z');
  });

  it('summer start is +3h', () => {
    expect(parseDate('2024-07-01').toISOString()).toBe('2024-06-30T21:00:00.000Z');
  });

  it('throws with the exact "Invalid date format" message for an invalid string', () => {
    expect(() => parseDate('not-a-date')).toThrow(
      'Invalid date format: not-a-date. Expected YYYY-MM-DD.'
    );
  });

  it.each([
    'January 5, 2024',
    '2024-1-5',
    '2024-01-15T10:00:00Z',
    '2024-02-30',
    '20240115',
    '2024-13-01',
    '',
  ])('parseDate rejects %j with the exact YYYY-MM-DD message', (s) => {
    expect(() => parseDate(s)).toThrow(`Invalid date format: ${s}. Expected YYYY-MM-DD.`);
  });

  it('parseDate accepts a leap day', () => {
    expect(parseDate('2024-02-29').toISOString()).toBe('2024-02-28T22:00:00.000Z');
  });

  it('parseEndDate is the last ms of that Israel day (inclusive end of day)', () => {
    expect(parseEndDate('2024-01-31').toISOString()).toBe('2024-01-31T21:59:59.999Z');
    expect(parseEndDate('2024-07-01').toISOString()).toBe('2024-07-01T20:59:59.999Z');
    expect(() => parseEndDate('2024-1-31')).toThrow(
      'Invalid date format: 2024-1-31. Expected YYYY-MM-DD.'
    );
  });
});

describe('handleToolCall — israeli_banks_list_providers', () => {
  it('returns all 17 providers with their credential fields', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_list_providers', {});

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const textBlock = result.content[0] as { type: string; text: string };
    expect(textBlock.type).toBe('text');
    const parsed = JSON.parse(textBlock.text) as unknown[];
    expect(parsed).toHaveLength(17);
    expect(parsed).toEqual(EXPECTED_PROVIDER_INFO);
  });
});

describe('handleToolCall — israeli_banks_fetch_transactions validation', () => {
  it('returns isError "Error: provider is required" when provider is missing', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      startDate: '2024-01-01',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: provider is required' }]);
  });

  it('returns isError "Error: startDate is required" when startDate is missing', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: startDate is required' }]);
  });

  it('returns isError with parseDate’s message when startDate is invalid', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: 'nonsense',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Invalid date format: nonsense. Expected YYYY-MM-DD.' },
    ]);
  });

  it('returns isError with parseDate’s message when endDate is invalid', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: '2024-01-01',
      endDate: 'nonsense',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Invalid date format: nonsense. Expected YYYY-MM-DD.' },
    ]);
  });

  it('returns isError for a metacharacter itemName without calling the client', async () => {
    const { client, calls } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'isracard',
      startDate: '2024-01-01',
      itemName: 'x"; echo pwned; "',
    });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    const textBlock = result.content[0] as { type: string; text: string };
    expect(textBlock.text).toMatch(/Invalid 1Password item name/);
    expect(textBlock.text).not.toContain('pwned');
  });

  it('returns isError when itemName is not a string', async () => {
    const { client, calls } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'isracard',
      startDate: '2024-01-01',
      itemName: 42,
    });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    const textBlock = result.content[0] as { type: string; text: string };
    expect(textBlock.text).toMatch(/itemName must be a string/);
  });
});

describe('handleToolCall — israeli_banks_fetch_transactions happy path', () => {
  it('calls fetchTransactions with parsed start/end Dates and the itemName passed through', async () => {
    const { client, calls } = createStubClient(() =>
      Promise.resolve({ success: true, accounts: [] })
    );

    await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'isracard',
      startDate: '2024-01-01',
      endDate: '2024-01-31',
      itemName: 'Isracard-Sam',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.provider).toBe('isracard');
    // Israel wall-clock bounds (winter, +2h) — see the parseDate/parseEndDate describe above.
    expect(calls[0]?.startDate.toISOString()).toBe('2023-12-31T22:00:00.000Z');
    expect(calls[0]?.endDate?.toISOString()).toBe('2024-01-31T21:59:59.999Z');
    expect(calls[0]?.itemName).toBe('Isracard-Sam');
  });

  it('passes endDate as undefined when it is omitted from the input', async () => {
    const { client, calls } = createStubClient(() =>
      Promise.resolve({ success: true, accounts: [] })
    );

    await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: '2024-01-01',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.endDate).toBeUndefined();
    expect(calls[0]?.itemName).toBeUndefined();
  });

  it('still forwards a legitimate custom itemName (Hebrew, spaces, parens) to the client', async () => {
    const { client, calls } = createStubClient(() =>
      Promise.resolve({ success: true, accounts: [] })
    );

    await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'isracard',
      startDate: '2024-01-01',
      itemName: 'ישראכרט - סאם (S)',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.itemName).toBe('ישראכרט - סאם (S)');
  });

  it('serializes a successful result into the accountNumber/balance/transactionCount/transactions summary shape', async () => {
    const { client } = createStubClient(() =>
      Promise.resolve({
        success: true,
        accounts: [
          {
            accountNumber: '12345',
            balance: 10000,
            txns: [
              {
                type: 'normal',
                date: '2024-01-15',
                processedDate: '2024-01-15',
                originalAmount: -100,
                originalCurrency: 'ILS',
                chargedAmount: -100,
                description: 'Test transaction',
                status: 'completed',
              },
            ],
          },
        ],
      })
    );

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: '2024-01-01',
    });

    expect(result.isError).toBeUndefined();
    const textBlock = result.content[0] as { type: string; text: string };
    expect(JSON.parse(textBlock.text)).toEqual({
      success: true,
      accountCount: 1,
      accounts: [
        {
          accountNumber: '12345',
          balance: 10000,
          transactionCount: 1,
          transactions: [
            {
              type: 'normal',
              date: '2024-01-15',
              processedDate: '2024-01-15',
              originalAmount: -100,
              originalCurrency: 'ILS',
              chargedAmount: -100,
              description: 'Test transaction',
              status: 'completed',
            },
          ],
        },
      ],
    });
  });
});

describe('handleToolCall — israeli_banks_fetch_transactions failure paths', () => {
  it('returns isError in the exact "Error fetching transactions: <msg> (<errorType>)" format on a scraper failure', async () => {
    const { client } = createStubClient(() =>
      Promise.resolve({
        success: false,
        errorType: 'invalidPassword',
        errorMessage: 'Invalid password',
      })
    );

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: '2024-01-01',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Error fetching transactions: Invalid password (invalidPassword)',
      },
    ]);
  });

  it('shapes a thrown client error via the catch-all "Error: <msg>" wrapper', async () => {
    const client = createThrowingStubClient(new Error('boom'));

    const result = await handleToolCall(client, 'israeli_banks_fetch_transactions', {
      provider: 'hapoalim',
      startDate: '2024-01-01',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: boom' }]);
  });
});

describe('handleToolCall — unknown tool', () => {
  it('returns isError "Error: Unknown tool: <name>" for an unrecognized tool name', async () => {
    const { client } = createStubClient(() => Promise.reject(new Error('not used')));

    const result = await handleToolCall(client, 'not_a_real_tool', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Unknown tool: not_a_real_tool' },
    ]);
  });
});
