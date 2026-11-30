/**
 * Tests for the YNAB MCP server's tool layer (tools.ts).
 *
 * Unlike the israeli-banks server's tools.ts (which calls
 * `ScraperClient.getSupportedProviders()` as a static method and therefore
 * imports `ScraperClient` as a value, pulling in `child_process`), this
 * server's tools.ts only needs `YnabClient` as a TYPE (for the `YnabToolClient`
 * structural interface) — every call in `handleToolCall` is an instance
 * method invoked on the injected `client`. So this file can use a plain
 * static import; there's no module-scope `child_process`/network dependency
 * to mock before importing tools.ts.
 */

import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  TOOLS,
  handleToolCall,
  isWritingTool,
  listTools,
  writeModeFromEnv,
  type ToolCallOptions,
  type YnabToolClient,
} from './tools.js';
import type {
  BudgetsResponse,
  AccountsResponse,
  CategoriesResponse,
  TransactionsResponse,
  SaveTransactionsResponse,
  SingleTransactionResponse,
  PayeesResponse,
} from './types.js';

/** Records every call made to it, keyed by method name. */
interface RecordedCalls {
  getBudgets: unknown[][];
  getAccounts: unknown[][];
  getCategories: unknown[][];
  getTransactions: unknown[][];
  createTransactions: unknown[][];
  updateTransaction: unknown[][];
  getPayees: unknown[][];
  getPayeeTransactions: unknown[][];
}

function createStubClient(overrides: Partial<YnabToolClient> = {}): {
  calls: RecordedCalls;
  client: YnabToolClient;
} {
  const calls: RecordedCalls = {
    getBudgets: [],
    getAccounts: [],
    getCategories: [],
    getTransactions: [],
    createTransactions: [],
    updateTransaction: [],
    getPayees: [],
    getPayeeTransactions: [],
  };

  const notUsed = (methodName: string) => (): Promise<never> => {
    throw new Error(`${methodName} not used in this test`);
  };

  const client: YnabToolClient = {
    getBudgets: async (...args) => {
      calls.getBudgets.push(args);
      return overrides.getBudgets ? overrides.getBudgets(...args) : notUsed('getBudgets')();
    },
    getAccounts: async (...args) => {
      calls.getAccounts.push(args);
      return overrides.getAccounts ? overrides.getAccounts(...args) : notUsed('getAccounts')();
    },
    getCategories: async (...args) => {
      calls.getCategories.push(args);
      return overrides.getCategories
        ? overrides.getCategories(...args)
        : notUsed('getCategories')();
    },
    getTransactions: async (...args) => {
      calls.getTransactions.push(args);
      return overrides.getTransactions
        ? overrides.getTransactions(...args)
        : notUsed('getTransactions')();
    },
    createTransactions: async (...args) => {
      calls.createTransactions.push(args);
      return overrides.createTransactions
        ? overrides.createTransactions(...args)
        : notUsed('createTransactions')();
    },
    updateTransaction: async (...args) => {
      calls.updateTransaction.push(args);
      return overrides.updateTransaction
        ? overrides.updateTransaction(...args)
        : notUsed('updateTransaction')();
    },
    getPayees: async (...args) => {
      calls.getPayees.push(args);
      return overrides.getPayees ? overrides.getPayees(...args) : notUsed('getPayees')();
    },
    getPayeeTransactions: async (...args) => {
      calls.getPayeeTransactions.push(args);
      return overrides.getPayeeTransactions
        ? overrides.getPayeeTransactions(...args)
        : notUsed('getPayeeTransactions')();
    },
  };

  return { calls, client };
}

/** One YNAB transaction as the update tool's client returns it. */
const mockTransaction = {
  id: 'tx-1',
  date: '2024-01-15',
  amount: -50000,
  memo: 'new memo',
  cleared: 'cleared' as const,
  approved: true,
  flag_color: null,
  flag_name: null,
  account_id: 'account-1',
  account_name: 'Checking',
  payee_id: 'payee-1',
  payee_name: 'Supermarket',
  category_id: 'cat-1',
  category_name: 'Groceries',
  transfer_account_id: null,
  transfer_transaction_id: null,
  matched_transaction_id: null,
  import_id: null,
  import_payee_name: null,
  import_payee_name_original: null,
  debt_transaction_type: null,
  deleted: false,
  subtransactions: [],
};

/** The writers' dispatch tests run with writes on; the write-mode tests below cover the rest. */
const WRITES_ON: ToolCallOptions = { writeMode: 'on' };

describe('TOOLS', () => {
  it('exposes exactly the 8 expected tool names', () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      'ynab_get_budgets',
      'ynab_get_accounts',
      'ynab_get_categories',
      'ynab_get_transactions',
      'ynab_create_transactions',
      'ynab_get_payees',
      'ynab_update_transaction',
      'ynab_get_payee_transactions',
    ]);
  });

  it('has the expected `required` array per tool', () => {
    const requiredByName = Object.fromEntries(
      TOOLS.map((tool) => [tool.name, tool.inputSchema.required])
    );
    expect(requiredByName).toEqual({
      ynab_get_budgets: [],
      ynab_get_accounts: ['budgetId'],
      ynab_get_categories: ['budgetId'],
      ynab_get_transactions: ['budgetId'],
      ynab_create_transactions: ['budgetId', 'transactions'],
      ynab_get_payees: ['budgetId'],
      ynab_update_transaction: ['budgetId', 'transactionId', 'transaction'],
      ynab_get_payee_transactions: ['budgetId', 'payeeId'],
    });
  });

  it('schema exposes date, amount, payee_id and subtransactions on ynab_update_transaction', () => {
    const tool = TOOLS.find((t) => t.name === 'ynab_update_transaction');
    const props =
      (tool?.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>)
        .transaction?.properties ?? {};
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(['date', 'amount', 'payee_id', 'subtransactions'])
    );
  });
});

describe('handleToolCall — ynab_get_budgets', () => {
  it('calls client.getBudgets and returns the JSON-shaped result', async () => {
    const budgetsResponse: BudgetsResponse = {
      budgets: [
        {
          id: 'budget-1',
          name: 'My Budget',
          last_modified_on: '2024-01-15T10:00:00Z',
          first_month: '2024-01-01',
          last_month: '2024-12-01',
        },
      ],
    };
    const { client, calls } = createStubClient({
      getBudgets: () => Promise.resolve(budgetsResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_budgets', {});

    expect(calls.getBudgets).toHaveLength(1);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(budgetsResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_get_accounts', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_accounts', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('calls client.getAccounts(budgetId) and returns the JSON-shaped result', async () => {
    const accountsResponse: AccountsResponse = { accounts: [] };
    const { client, calls } = createStubClient({
      getAccounts: () => Promise.resolve(accountsResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_accounts', { budgetId: 'budget-1' });

    expect(calls.getAccounts).toEqual([['budget-1']]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(accountsResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_get_categories', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_categories', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('calls client.getCategories(budgetId) and returns the JSON-shaped result', async () => {
    const categoriesResponse: CategoriesResponse = { category_groups: [] };
    const { client, calls } = createStubClient({
      getCategories: () => Promise.resolve(categoriesResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_categories', { budgetId: 'budget-1' });

    expect(calls.getCategories).toEqual([['budget-1']]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(categoriesResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_get_payees', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_payees', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('calls client.getPayees(budgetId) and returns the JSON-shaped result', async () => {
    const payeesResponse: PayeesResponse = { payees: [] };
    const { client, calls } = createStubClient({
      getPayees: () => Promise.resolve(payeesResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_payees', { budgetId: 'budget-1' });

    expect(calls.getPayees).toEqual([['budget-1']]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(payeesResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_get_transactions', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_transactions', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('builds an empty options object when accountId/sinceDate are both omitted', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getTransactions: () => Promise.resolve(transactionsResponse),
    });

    await handleToolCall(client, 'ynab_get_transactions', { budgetId: 'budget-1' });

    expect(calls.getTransactions).toStrictEqual([['budget-1', {}]]);
  });

  it('includes only accountId in options when only accountId is provided', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getTransactions: () => Promise.resolve(transactionsResponse),
    });

    await handleToolCall(client, 'ynab_get_transactions', {
      budgetId: 'budget-1',
      accountId: 'account-1',
    });

    expect(calls.getTransactions).toStrictEqual([['budget-1', { accountId: 'account-1' }]]);
  });

  it('includes only sinceDate in options when only sinceDate is provided', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getTransactions: () => Promise.resolve(transactionsResponse),
    });

    await handleToolCall(client, 'ynab_get_transactions', {
      budgetId: 'budget-1',
      sinceDate: '2024-01-01',
    });

    expect(calls.getTransactions).toStrictEqual([['budget-1', { sinceDate: '2024-01-01' }]]);
  });

  it('includes both accountId and sinceDate in options when both are provided', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getTransactions: () => Promise.resolve(transactionsResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_transactions', {
      budgetId: 'budget-1',
      accountId: 'account-1',
      sinceDate: '2024-01-01',
    });

    expect(calls.getTransactions).toStrictEqual([
      ['budget-1', { accountId: 'account-1', sinceDate: '2024-01-01' }],
    ]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(transactionsResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_create_transactions', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_create_transactions',
      {
        transactions: [],
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('returns isError "Error: transactions array is required" when transactions is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_create_transactions',
      {
        budgetId: 'budget-1',
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: transactions array is required' },
    ]);
  });

  it('returns isError "Error: transactions array is required" when transactions is not an array', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_create_transactions',
      {
        budgetId: 'budget-1',
        transactions: 'not-an-array',
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: transactions array is required' },
    ]);
  });

  it('calls client.createTransactions(budgetId, transactions) and returns the JSON-shaped result', async () => {
    const createResponse: SaveTransactionsResponse = {
      transaction_ids: ['tx-new-1'],
      duplicate_import_ids: [],
    };
    const { client, calls } = createStubClient({
      createTransactions: () => Promise.resolve(createResponse),
    });
    const transactions = [{ account_id: 'account-1', date: '2024-01-15', amount: -50000 }];

    const result = await handleToolCall(
      client,
      'ynab_create_transactions',
      {
        budgetId: 'budget-1',
        transactions,
      },
      WRITES_ON
    );

    expect(calls.createTransactions).toEqual([['budget-1', transactions]]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(createResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — ynab_update_transaction', () => {
  const updateResponse: SingleTransactionResponse = { transaction: mockTransaction };

  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        transactionId: 'tx-1',
        transaction: { memo: 'new memo' },
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('returns isError "Error: transactionId is required" when transactionId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'budget-1',
        transaction: { memo: 'new memo' },
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: transactionId is required' }]);
  });

  it('returns isError "Error: transaction object is required" when transaction is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'budget-1',
        transactionId: 'tx-1',
      },
      WRITES_ON
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: transaction object is required' },
    ]);
  });

  it('forwards budgetId, transactionId and the transaction object to client.updateTransaction', async () => {
    const { client, calls } = createStubClient({
      updateTransaction: () => Promise.resolve(updateResponse),
    });
    const transaction = { memo: 'new memo', approved: true };

    const result = await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'budget-1',
        transactionId: 'tx-1',
        transaction,
      },
      WRITES_ON
    );

    expect(calls.updateTransaction).toEqual([['budget-1', 'tx-1', transaction]]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(updateResponse, null, 2) },
    ]);
  });

  it('forwards only updatable keys — drops account_id, import_id and unknown keys', async () => {
    const { client, calls } = createStubClient({
      updateTransaction: () => Promise.resolve(updateResponse),
    });

    await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'b',
        transactionId: 't',
        transaction: { memo: 'm', account_id: 'evil', import_id: 'x', junk: 1 },
      },
      WRITES_ON
    );

    expect(calls.updateTransaction).toEqual([['b', 't', { memo: 'm' }]]);
  });

  it('forwards explicit nulls on allowlisted keys — key presence, not truthiness, decides', async () => {
    const { client, calls } = createStubClient({
      updateTransaction: () => Promise.resolve(updateResponse),
    });

    await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'b',
        transactionId: 't',
        transaction: { flag_color: null, category_id: null },
      },
      WRITES_ON
    );

    expect(calls.updateTransaction).toEqual([['b', 't', { flag_color: null, category_id: null }]]);
  });

  it('forwards date, amount, payee_id and subtransactions (needed by transfer/split flows)', async () => {
    const { client, calls } = createStubClient({
      updateTransaction: () => Promise.resolve(updateResponse),
    });
    const transaction = {
      date: '2026-05-01',
      amount: -600000,
      payee_id: 'tp-1',
      subtransactions: [
        { amount: -600000, category_id: 'c1' },
        { amount: -12000, category_id: 'c2' },
      ],
    };

    await handleToolCall(
      client,
      'ynab_update_transaction',
      {
        budgetId: 'b',
        transactionId: 't',
        transaction,
      },
      WRITES_ON
    );

    expect(calls.updateTransaction).toEqual([['b', 't', transaction]]);
  });
});

describe('handleToolCall — ynab_get_payee_transactions', () => {
  it('returns isError "Error: budgetId is required" when budgetId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_payee_transactions', {
      payeeId: 'payee-1',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: budgetId is required' }]);
  });

  it('returns isError "Error: payeeId is required" when payeeId is missing', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'ynab_get_payee_transactions', {
      budgetId: 'budget-1',
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: payeeId is required' }]);
  });

  it('builds an empty options object when sinceDate is omitted', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getPayeeTransactions: () => Promise.resolve(transactionsResponse),
    });

    await handleToolCall(client, 'ynab_get_payee_transactions', {
      budgetId: 'budget-1',
      payeeId: 'payee-1',
    });

    expect(calls.getPayeeTransactions).toStrictEqual([['budget-1', 'payee-1', {}]]);
  });

  it('forwards sinceDate in options when provided', async () => {
    const transactionsResponse: TransactionsResponse = { transactions: [], server_knowledge: 0 };
    const { client, calls } = createStubClient({
      getPayeeTransactions: () => Promise.resolve(transactionsResponse),
    });

    const result = await handleToolCall(client, 'ynab_get_payee_transactions', {
      budgetId: 'budget-1',
      payeeId: 'payee-1',
      sinceDate: '2024-01-01',
    });

    expect(calls.getPayeeTransactions).toStrictEqual([
      ['budget-1', 'payee-1', { sinceDate: '2024-01-01' }],
    ]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(transactionsResponse, null, 2) },
    ]);
  });
});

describe('handleToolCall — unknown tool', () => {
  it('returns isError "Error: Unknown tool: <name>" for an unrecognized tool name', async () => {
    const { client } = createStubClient();

    const result = await handleToolCall(client, 'not_a_real_tool', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Unknown tool: not_a_real_tool' },
    ]);
  });
});

describe('handleToolCall — client rejection', () => {
  it('shapes a thrown client error via the catch-all "Error: <msg>" wrapper', async () => {
    const { client } = createStubClient({
      getBudgets: () => Promise.reject(new Error('boom')),
    });

    const result = await handleToolCall(client, 'ynab_get_budgets', {});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Error: boom' }]);
  });
});

describe('TOOLS — annotations', () => {
  const READ_ONLY_TOOLS = [
    'ynab_get_budgets',
    'ynab_get_accounts',
    'ynab_get_categories',
    'ynab_get_transactions',
    'ynab_get_payees',
    'ynab_get_payee_transactions',
  ];
  const WRITING_TOOLS = ['ynab_create_transactions', 'ynab_update_transaction'];

  it('gives every tool a title and explicit read-only and open-world hints', () => {
    for (const tool of TOOLS) {
      expect(typeof tool.annotations?.title).toBe('string');
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      expect(tool.annotations?.openWorldHint).toBe(true);
    }
  });

  it('marks exactly the six getters read-only', () => {
    const readOnly = TOOLS.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
    expect(readOnly.sort()).toEqual([...READ_ONLY_TOOLS].sort());
  });

  it('marks the two writers as writing: create is additive, update is destructive and idempotent', () => {
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t.annotations]));
    expect(byName.ynab_create_transactions).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(byName.ynab_update_transaction).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(
      TOOLS.filter(isWritingTool)
        .map((t) => t.name)
        .sort()
    ).toEqual([...WRITING_TOOLS].sort());
  });

  it('warns on each writer that the app review step is absent', () => {
    for (const name of WRITING_TOOLS) {
      const description = TOOLS.find((t) => t.name === name)?.description ?? '';
      expect(description).toContain('Writes to the real budget');
      expect(description).toContain('this tool has no such step');
    }
  });

  it('treats a tool without annotations as a writer (fails closed)', () => {
    expect(isWritingTool({ name: 'x', inputSchema: { type: 'object' } })).toBe(true);
  });
});

describe('write mode (YNAB_MCP_ALLOW_WRITES, YNAB_MCP_READ_ONLY)', () => {
  const WRITERS = ['ynab_create_transactions', 'ynab_update_transaction'];
  const READERS = TOOLS.filter((t) => !WRITERS.includes(t.name)).map((t) => t.name);
  /** Arguments either writer would accept, so a refusal is the only reason it does not run. */
  const WRITE_ARGS = {
    budgetId: 'last-used',
    transactionId: 'aa000001-0000-4000-8000-000000000001',
    transaction: { memo: 'x' },
    transactions: [
      { account_id: 'aa000002-0000-4000-8000-000000000002', date: '2026-01-02', amount: -1000 },
    ],
  };
  const offRefusal = (name: string): string =>
    `Error: ${name} is disabled: this server is read-only unless YNAB_MCP_ALLOW_WRITES=1 is set in its environment. Set it and restart the server to allow writes; they reach the budget with no review step.`;
  const lockedRefusal = (name: string): string =>
    `Error: ${name} is disabled: YNAB_MCP_READ_ONLY=1 keeps this server read-only, even with YNAB_MCP_ALLOW_WRITES=1. To allow writes, remove YNAB_MCP_READ_ONLY, set YNAB_MCP_ALLOW_WRITES=1 and restart the server.`;

  /** The four combinations the decision names, and what each one gives. */
  const COMBINATIONS: [string, Record<string, string | undefined>, 'on' | 'off' | 'locked'][] = [
    ['both unset', {}, 'off'],
    ['YNAB_MCP_ALLOW_WRITES=1', { YNAB_MCP_ALLOW_WRITES: '1' }, 'on'],
    ['YNAB_MCP_ALLOW_WRITES=true', { YNAB_MCP_ALLOW_WRITES: 'true' }, 'off'],
    [
      'both set to 1 (read-only wins)',
      { YNAB_MCP_ALLOW_WRITES: '1', YNAB_MCP_READ_ONLY: '1' },
      'locked',
    ],
  ];

  it.each(COMBINATIONS)('%s gives write mode %s', (_label, env, mode) => {
    expect(writeModeFromEnv(env)).toBe(mode);
  });

  it('turns writes on only for YNAB_MCP_ALLOW_WRITES exactly 1', () => {
    for (const value of ['true', 'yes', '', '0', ' 1', '1 ', '01', undefined]) {
      expect([value, writeModeFromEnv({ YNAB_MCP_ALLOW_WRITES: value })]).toEqual([value, 'off']);
    }
  });

  it('locks only for YNAB_MCP_READ_ONLY exactly 1', () => {
    expect(writeModeFromEnv({ YNAB_MCP_READ_ONLY: '1' })).toBe('locked');
    expect(writeModeFromEnv({ YNAB_MCP_ALLOW_WRITES: 'true', YNAB_MCP_READ_ONLY: '1' })).toBe(
      'locked'
    );
    for (const value of ['true', 'yes', '', '0', undefined]) {
      expect([
        value,
        writeModeFromEnv({ YNAB_MCP_ALLOW_WRITES: '1', YNAB_MCP_READ_ONLY: value }),
      ]).toEqual([value, 'on']);
    }
  });

  it.each(COMBINATIONS)('%s: lists the writers only when writes are on', (_label, env, mode) => {
    const names = listTools({ writeMode: writeModeFromEnv(env) }).map((t) => t.name);
    expect(names).toEqual(mode === 'on' ? TOOLS.map((t) => t.name) : READERS);
  });

  it('lists only the six readers when given no options', () => {
    expect(listTools().map((t) => t.name)).toEqual(READERS);
    expect(READERS).toHaveLength(6);
  });

  it.each(WRITERS)('refuses %s by default without reaching the client', async (name) => {
    const { client, calls } = createStubClient();
    const result = await handleToolCall(client, name, WRITE_ARGS);
    expect(result).toEqual({ content: [{ type: 'text', text: offRefusal(name) }], isError: true });
    expect(calls.createTransactions).toEqual([]);
    expect(calls.updateTransaction).toEqual([]);
  });

  it.each(
    COMBINATIONS.flatMap(([label, env, mode]) =>
      WRITERS.map((name) => [label, name, env, mode] as const)
    )
  )(
    '%s: %s runs only when writes are on, and a refusal names what turns them on',
    async (_label, name, env, mode) => {
      const { client, calls } = createStubClient({
        createTransactions: () =>
          Promise.resolve({ transaction_ids: [], duplicate_import_ids: [] }),
        updateTransaction: () => Promise.resolve({ transaction: mockTransaction }),
      });
      const result = await handleToolCall(client, name, WRITE_ARGS, {
        writeMode: writeModeFromEnv(env),
      });
      const reached = calls.createTransactions.length + calls.updateTransaction.length;
      if (mode === 'on') {
        expect(result.isError).toBeUndefined();
        expect(reached).toBe(1);
      } else {
        const text = mode === 'locked' ? lockedRefusal(name) : offRefusal(name);
        expect(result).toEqual({ content: [{ type: 'text', text }], isError: true });
        expect(text).toContain('YNAB_MCP_ALLOW_WRITES=1');
        expect(reached).toBe(0);
      }
    }
  );

  it.each(COMBINATIONS)('%s: still runs the getters', async (_label, env) => {
    const { client, calls } = createStubClient({
      getBudgets: () => Promise.resolve({ budgets: [] }),
    });
    const result = await handleToolCall(
      client,
      'ynab_get_budgets',
      {},
      {
        writeMode: writeModeFromEnv(env),
      }
    );
    expect(result.isError).toBeUndefined();
    expect(calls.getBudgets).toHaveLength(1);
  });

  it('still reports an unknown tool as unknown with writes off', async () => {
    const { client } = createStubClient();
    const result = await handleToolCall(client, 'not_a_real_tool', {});
    expect(result.content).toEqual([
      { type: 'text', text: 'Error: Unknown tool: not_a_real_tool' },
    ]);
  });

  it('covers a new writer automatically: hidden and refused unless writes are on', async () => {
    // A tool added without `readOnlyHint: true` is a writer (isWritingTool fails closed), so the
    // default hides and refuses it with no change to listTools or handleToolCall.
    const unmarked: Tool = { name: 'ynab_new_tool', inputSchema: { type: 'object' } };
    const marked: Tool = {
      name: 'ynab_new_writer',
      annotations: { readOnlyHint: false },
      inputSchema: { type: 'object' },
    };
    TOOLS.push(unmarked, marked);
    try {
      for (const tool of [unmarked, marked]) {
        expect(listTools().map((t) => t.name)).not.toContain(tool.name);
        expect(listTools({ writeMode: 'locked' }).map((t) => t.name)).not.toContain(tool.name);
        expect(listTools({ writeMode: 'on' }).map((t) => t.name)).toContain(tool.name);
        const { client } = createStubClient();
        const off = await handleToolCall(client, tool.name, {});
        expect(off.content).toEqual([{ type: 'text', text: offRefusal(tool.name) }]);
        const locked = await handleToolCall(client, tool.name, {}, { writeMode: 'locked' });
        expect(locked.content).toEqual([{ type: 'text', text: lockedRefusal(tool.name) }]);
      }
    } finally {
      TOOLS.splice(TOOLS.indexOf(unmarked), 2);
    }
    expect(TOOLS.map((t) => t.name)).not.toContain('ynab_new_tool');
  });

  it.each(WRITERS)(
    'refuses %s with writes off even when its TOOLS entry is missing (the gate is an allow-list)',
    async (name) => {
      // A dispatch branch whose TOOLS entry was removed or renamed must not run: with writes off,
      // only a listed tool marked read-only reaches the switch.
      const index = TOOLS.findIndex((t) => t.name === name);
      const [entry] = TOOLS.splice(index, 1);
      try {
        const { client, calls } = createStubClient({
          createTransactions: () =>
            Promise.resolve({ transaction_ids: [], duplicate_import_ids: [] }),
          updateTransaction: () => Promise.resolve({ transaction: mockTransaction }),
        });
        const optionSets: ToolCallOptions[] = [{}, { writeMode: 'off' }, { writeMode: 'locked' }];
        for (const options of optionSets) {
          const result = await handleToolCall(client, name, WRITE_ARGS, options);
          expect([options, result]).toEqual([
            options,
            { content: [{ type: 'text', text: `Error: Unknown tool: ${name}` }], isError: true },
          ]);
        }
        expect(calls.createTransactions).toEqual([]);
        expect(calls.updateTransaction).toEqual([]);
      } finally {
        if (entry !== undefined) TOOLS.splice(index, 0, entry);
      }
      expect(TOOLS.filter((t) => t.name === name)).toHaveLength(1);
    }
  );
});

describe('handleToolCall — the dispatch switch and TOOLS', () => {
  /** The `case '<name>':` labels of `handleToolCall`'s switch, read from the source. */
  function caseLabels(): string[] {
    const source = fs.readFileSync(new URL('./tools.ts', import.meta.url), 'utf8');
    const start = source.indexOf('export async function handleToolCall(');
    expect(start).toBeGreaterThan(-1);
    return [...source.slice(start).matchAll(/^\s*case '([^']+)':/gm)].flatMap((m) => m[1] ?? []);
  }

  it('dispatches exactly the TOOLS names, each once', () => {
    const labels = caseLabels();
    // Vacuity guard: the switch has a branch per tool.
    expect(labels.length).toBeGreaterThanOrEqual(8);
    expect([...labels].sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(new Set(labels).size).toBe(labels.length);
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });
});
