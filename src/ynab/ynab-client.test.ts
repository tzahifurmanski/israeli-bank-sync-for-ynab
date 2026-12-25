/**
 * Tests for YNAB API Client
 */

import { itemAt } from '../sync/test-support/index.js';
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { YnabClient, isYnabRefusal, ynabErrorStatus, type YnabCall } from './ynab-client.js';
import { jsonResponse, textResponse } from './test-support/fake-response.js';
import type { Budget, Account, Transaction, CategoryGroup } from './types.js';

// Mock fetch globally
const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

describe('YnabClient', () => {
  let client: YnabClient;

  beforeEach(() => {
    // Create client with direct token (bypasses 1Password)
    client = new YnabClient({ accessToken: 'test-token' });
    mockFetch.mockReset();
  });

  describe('getBudgets', () => {
    it('should fetch budgets successfully', async () => {
      const mockBudgets: Budget[] = [
        {
          id: 'budget-1',
          name: 'My Budget',
          last_modified_on: '2024-01-15T10:00:00Z',
          first_month: '2024-01-01',
          last_month: '2024-12-01',
        },
      ];

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { budgets: mockBudgets } }));

      const result = await client.getBudgets();

      expect(result.budgets).toHaveLength(1);
      expect(result.budgets[0]?.name).toBe('My Budget');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token',
          }),
        })
      );
    });
  });

  describe('baseUrl', () => {
    it('targets the given base URL instead of the default', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { budgets: [] } }));
      await new YnabClient({ accessToken: 't', baseUrl: 'http://127.0.0.1:5555/v1' }).getBudgets();
      expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:5555/v1/budgets', expect.anything());
    });
  });

  describe('getAccounts', () => {
    it('should fetch accounts for a budget', async () => {
      const mockAccounts: Account[] = [
        {
          id: 'account-1',
          name: 'Checking',
          type: 'checking',
          on_budget: true,
          closed: false,
          balance: 1000000,
          cleared_balance: 900000,
          uncleared_balance: 100000,
          transfer_payee_id: 'payee-1',
          deleted: false,
        },
      ];

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { accounts: mockAccounts } }));

      const result = await client.getAccounts('budget-1');

      expect(result.accounts).toHaveLength(1);
      expect(result.accounts[0]?.name).toBe('Checking');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/accounts',
        expect.any(Object)
      );
    });

    it('should support "last-used" budget ID', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { accounts: [] } }));

      await client.getAccounts('last-used');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/last-used/accounts',
        expect.any(Object)
      );
    });
  });

  describe('getTransactions', () => {
    const mockTransaction: Transaction = {
      id: 'tx-1',
      date: '2024-01-15',
      amount: -50000,
      memo: 'Groceries',
      cleared: 'cleared',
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

    it('should fetch all transactions for a budget', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [mockTransaction], server_knowledge: 1000 } })
      );

      const result = await client.getTransactions('budget-1');

      expect(result.transactions).toHaveLength(1);
      expect(result.transactions[0]?.amount).toBe(-50000);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions',
        expect.any(Object)
      );
    });

    it('should filter by account ID', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [mockTransaction], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', { accountId: 'account-1' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/accounts/account-1/transactions',
        expect.any(Object)
      );
    });

    it('should filter by since date', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', { sinceDate: '2024-01-01' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions?since_date=2024-01-01',
        expect.any(Object)
      );
    });

    it('should combine account ID and since date filters', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', {
        accountId: 'account-1',
        sinceDate: '2024-01-01',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/accounts/account-1/transactions?since_date=2024-01-01',
        expect.any(Object)
      );
    });

    it('should use the unapproved-transactions path for type "unapproved"', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', { type: 'unapproved' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions/unapproved',
        expect.any(Object)
      );
    });

    it('should use the uncategorized-transactions path for type "uncategorized"', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', { type: 'uncategorized' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions/uncategorized',
        expect.any(Object)
      );
    });

    it('should prefer the accountId path over type when both are provided', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getTransactions('budget-1', {
        accountId: 'account-1',
        type: 'unapproved',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/accounts/account-1/transactions',
        expect.any(Object)
      );
    });
  });

  describe('getPayees', () => {
    it('should fetch payees for a budget', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          data: {
            payees: [
              { id: 'payee-1', name: 'Supermarket', transfer_account_id: null, deleted: false },
            ],
          },
        })
      );

      const result = await client.getPayees('budget-1');

      expect(result.payees).toHaveLength(1);
      expect(result.payees[0]?.name).toBe('Supermarket');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/payees',
        expect.any(Object)
      );
    });
  });

  describe('getPayeeTransactions', () => {
    it('should fetch transactions for a payee without options', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getPayeeTransactions('budget-1', 'payee-1');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/payees/payee-1/transactions',
        expect.any(Object)
      );
    });

    it('should include since_date when sinceDate is provided', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transactions: [], server_knowledge: 1000 } })
      );

      await client.getPayeeTransactions('budget-1', 'payee-1', { sinceDate: '2024-01-01' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/payees/payee-1/transactions?since_date=2024-01-01',
        expect.any(Object)
      );
    });
  });

  describe('updateTransaction', () => {
    it('should PUT the transaction fields wrapped in a { transaction } body', async () => {
      const mockTransaction: Transaction = {
        id: 'tx-1',
        date: '2024-01-15',
        amount: -50000,
        memo: 'Updated memo',
        cleared: 'cleared',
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

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transaction: mockTransaction } }));

      const result = await client.updateTransaction('budget-1', 'tx-1', {
        memo: 'Updated memo',
        approved: true,
      });

      expect(result.transaction.id).toBe('tx-1');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions/tx-1',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            transaction: { memo: 'Updated memo', approved: true },
          }),
        })
      );
    });
  });

  describe('updateTransactions (bulk cleared PATCH)', () => {
    it('PATCHes the collection with a { transactions } body', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ data: { transaction_ids: ['t1'], duplicate_import_ids: [] } })
      );

      const result = await client.updateTransactions('b1', [{ id: 't1', cleared: 'reconciled' }]);

      expect(result.transaction_ids).toEqual(['t1']);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/b1/transactions',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ transactions: [{ id: 't1', cleared: 'reconciled' }] }),
        })
      );
    });

    it('rejects a 400 as a refusal, so nothing is assumed written', async () => {
      mockFetch.mockResolvedValueOnce(textResponse('{"error":{"detail":"bad"}}', { status: 400 }));
      const error = await client
        .updateTransactions('b1', [{ id: 't1', cleared: 'reconciled' }])
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(error).toBeInstanceOf(Error);
      expect(isYnabRefusal(error)).toBe(true);
    });
  });

  describe('getCategories', () => {
    it('should fetch categories for a budget', async () => {
      const mockCategories: CategoryGroup[] = [
        {
          id: 'group-1',
          name: 'Monthly Bills',
          hidden: false,
          deleted: false,
          categories: [
            {
              id: 'cat-1',
              category_group_id: 'group-1',
              category_group_name: 'Monthly Bills',
              name: 'Rent',
              hidden: false,
              budgeted: 1000000,
              activity: -1000000,
              balance: 0,
              deleted: false,
            },
          ],
        },
      ];

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { category_groups: mockCategories } }));

      const result = await client.getCategories('budget-1');

      expect(result.category_groups).toHaveLength(1);
      expect(result.category_groups[0]?.categories[0]?.name).toBe('Rent');
    });
  });

  describe('createTransactions', () => {
    it('should create a single transaction', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          data: {
            transaction_ids: ['tx-new-1'],
            transactions: [
              {
                id: 'tx-new-1',
                date: '2024-01-15',
                amount: -50000,
                account_id: 'account-1',
              },
            ],
            duplicate_import_ids: [],
          },
        })
      );

      const result = await client.createTransactions('budget-1', [
        {
          account_id: 'account-1',
          date: '2024-01-15',
          amount: -50000,
          payee_name: 'Test Payee',
          memo: 'Test memo',
        },
      ]);

      expect(result.transaction_ids).toContain('tx-new-1');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            transactions: [
              {
                account_id: 'account-1',
                date: '2024-01-15',
                amount: -50000,
                payee_name: 'Test Payee',
                memo: 'Test memo',
              },
            ],
          }),
        })
      );
    });

    it('should handle duplicate import IDs', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          data: {
            transaction_ids: [],
            transactions: [],
            duplicate_import_ids: ['YNAB:-50000:2024-01-15:1'],
          },
        })
      );

      const result = await client.createTransactions('budget-1', [
        {
          account_id: 'account-1',
          date: '2024-01-15',
          amount: -50000,
          import_id: 'YNAB:-50000:2024-01-15:1',
        },
      ]);

      expect(result.duplicate_import_ids).toContain('YNAB:-50000:2024-01-15:1');
      expect(result.transaction_ids).toHaveLength(0);
    });
  });

  describe('deleteTransaction', () => {
    it('should delete a transaction', async () => {
      const mockTransaction: Transaction = {
        id: 'tx-1',
        date: '2024-01-15',
        amount: -50000,
        memo: 'Groceries',
        cleared: 'cleared',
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
        deleted: true,
        subtransactions: [],
      };

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transaction: mockTransaction } }));

      const result = await client.deleteTransaction('budget-1', 'tx-1');

      expect(result.transaction.id).toBe('tx-1');
      expect(result.transaction.deleted).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions/tx-1',
        expect.objectContaining({
          method: 'DELETE',
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token',
          }),
        })
      );
    });
  });

  describe('getTransactionById', () => {
    it('should fetch a single transaction by id', async () => {
      const mockTransaction: Transaction = {
        id: 'tx-1',
        date: '2024-01-15',
        amount: -50000,
        memo: 'Groceries',
        cleared: 'cleared',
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

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transaction: mockTransaction } }));

      const result = await client.getTransactionById('budget-1', 'tx-1');

      expect(result.transaction.id).toBe('tx-1');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.ynab.com/v1/budgets/budget-1/transactions/tx-1',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token',
          }),
        })
      );
    });

    it('should support a composite scheduled-occurrence id (uuid_date)', async () => {
      const compositeId = 'aa000007-0000-4000-8000-000000000007_2026-07-18';
      const mockTransaction: Transaction = {
        id: compositeId,
        date: '2026-07-18',
        amount: -10000,
        memo: null,
        cleared: 'uncleared',
        approved: false,
        flag_color: null,
        flag_name: null,
        account_id: 'account-1',
        account_name: 'Checking',
        payee_id: 'payee-1',
        payee_name: 'Recurring Payee',
        category_id: 'cat-1',
        category_name: 'Bills',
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

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transaction: mockTransaction } }));

      const result = await client.getTransactionById('budget-1', compositeId);

      expect(result.transaction.id).toBe(compositeId);
      expect(mockFetch).toHaveBeenCalledWith(
        `https://api.ynab.com/v1/budgets/budget-1/transactions/${compositeId}`,
        expect.any(Object)
      );
    });
  });

  describe('error handling', () => {
    it('should throw on API error', async () => {
      mockFetch.mockResolvedValueOnce(
        textResponse(
          JSON.stringify({
            error: {
              id: '401',
              name: 'unauthorized',
              detail: 'Invalid token',
            },
          }),
          { status: 401 }
        )
      );

      await expect(client.getBudgets()).rejects.toThrow('YNAB API error (401): Invalid token');
    });

    it('should handle non-JSON error responses', async () => {
      mockFetch.mockResolvedValueOnce(textResponse('Internal Server Error', { status: 500 }));

      await expect(client.getBudgets()).rejects.toThrow(
        'YNAB API error (500): Internal Server Error'
      );
    });
  });

  describe('utility methods', () => {
    describe('generateImportId', () => {
      it('should generate correct import ID format', () => {
        const importId = YnabClient.generateImportId(-50000, '2024-01-15', 1);
        expect(importId).toBe('YNAB:-50000:2024-01-15:1');
      });

      it('should default occurrence to 1', () => {
        const importId = YnabClient.generateImportId(-50000, '2024-01-15');
        expect(importId).toBe('YNAB:-50000:2024-01-15:1');
      });

      it('should handle positive amounts', () => {
        const importId = YnabClient.generateImportId(100000, '2024-01-15', 2);
        expect(importId).toBe('YNAB:100000:2024-01-15:2');
      });
    });

    describe('toMilliunits', () => {
      it('should convert regular amounts to milliunits', () => {
        expect(YnabClient.toMilliunits(123.45)).toBe(123450);
        expect(YnabClient.toMilliunits(1)).toBe(1000);
        expect(YnabClient.toMilliunits(-50.5)).toBe(-50500);
      });

      it('should handle rounding', () => {
        expect(YnabClient.toMilliunits(123.456)).toBe(123456);
        expect(YnabClient.toMilliunits(123.4567)).toBe(123457);
      });
    });

    describe('fromMilliunits', () => {
      it('should convert milliunits to regular amounts', () => {
        expect(YnabClient.fromMilliunits(123450)).toBe(123.45);
        expect(YnabClient.fromMilliunits(1000)).toBe(1);
        expect(YnabClient.fromMilliunits(-50500)).toBe(-50.5);
      });
    });
  });

  describe('path parameter encoding', () => {
    it('URL-encodes budget, account, payee and transaction ids', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { accounts: [] } }));
      await client.getAccounts('bud get/1');
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.ynab.com/v1/budgets/bud%20get%2F1/accounts',
        expect.any(Object)
      );

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transactions: [] } }));
      await client.getTransactions('b', { accountId: 'a/b' });
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.ynab.com/v1/budgets/b/accounts/a%2Fb/transactions',
        expect.any(Object)
      );

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transaction: {} } }));
      await client.updateTransaction('b', 't/x', { memo: 'm' });
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.ynab.com/v1/budgets/b/transactions/t%2Fx',
        expect.any(Object)
      );

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transactions: [] } }));
      await client.getPayeeTransactions('b', 'p q');
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.ynab.com/v1/budgets/b/payees/p%20q/transactions',
        expect.any(Object)
      );
    });

    it('leaves the "last-used" budget alias untouched', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { accounts: [] } }));
      await client.getAccounts('last-used');
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.ynab.com/v1/budgets/last-used/accounts',
        expect.any(Object)
      );
    });
  });

  describe('onCall (what the log is told of each request)', () => {
    const calls: YnabCall[] = [];
    const observed = (): YnabClient =>
      new YnabClient({
        accessToken: 't',
        sleep: async () => {},
        onCall: (call) => {
          calls.push(call);
        },
      });
    beforeEach(() => {
      calls.length = 0;
    });

    it('names the method, the path without its ids or query, the status and the time', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { transactions: [] } }));
      await observed().getTransactions('budget-1', {
        accountId: 'acct-1',
        sinceDate: '2026-01-01',
      });
      expect(calls).toEqual([
        {
          method: 'GET',
          path: '/budgets/{budget}/accounts/{account}/transactions',
          status: 200,
          durationMs: expect.any(Number),
          outcome: 'ok',
        },
      ]);
      expect(JSON.stringify(calls)).not.toMatch(/budget-1|acct-1|2026-01-01/);
    });

    it("reports a refusal by its status, never by YNAB's text, which can name a row", async () => {
      mockFetch.mockResolvedValueOnce(
        textResponse('{"error":{"detail":"Corner Shop is not valid"}}', { status: 400 })
      );
      await expect(observed().getPayees('b')).rejects.toThrow('Corner Shop');
      expect(calls).toMatchObject([{ status: 400, outcome: 'refused' }]);
      expect(JSON.stringify(calls)).not.toContain('Corner Shop');
    });

    it.each([
      [
        '{"error":{"id":"404.2","name":"resource_not_found","detail":"x"}}',
        '404.2 resource_not_found',
      ],
      ['{"error":{"id":"400","name":"Corner Shop","detail":"x"}}', '400'],
      ['{"error":{"id":7101,"name":null}}', undefined],
      ['<html>Corner Shop</html>', undefined],
    ])(
      "names YNAB's kind of refusal only in the shape YNAB documents: %s",
      async (body, refusal) => {
        mockFetch.mockResolvedValueOnce(textResponse(body, { status: 404 }));
        await expect(observed().getBudgets()).rejects.toThrow('(404)');
        expect(itemAt(calls, 0).refusal).toBe(refusal);
      }
    );

    it('reports a rate limit with its wait, then the request that followed', async () => {
      mockFetch
        .mockResolvedValueOnce(textResponse('', { status: 429, headers: { 'Retry-After': '2' } }))
        .mockResolvedValueOnce(jsonResponse({ data: { budgets: [] } }));
      await observed().getBudgets();
      expect(calls).toMatchObject([
        { status: 429, outcome: 'rate_limited', waitMs: 2000 },
        { status: 200, outcome: 'ok' },
      ]);
    });

    it('reports a second rate limit as a refusal', async () => {
      const limited = () => textResponse('', { status: 429 });
      mockFetch.mockResolvedValueOnce(limited()).mockResolvedValueOnce(limited());
      await expect(observed().getBudgets()).rejects.toThrow('(429)');
      expect(calls.map((c) => c.outcome)).toEqual(['rate_limited', 'refused']);
    });

    it.each([
      ['timeout', new DOMException('aborted', 'TimeoutError')],
      ['network', new Error('fetch failed', { cause: new Error('ECONNRESET') })],
    ])('reports a %s with no status and with its error', async (outcome, error) => {
      mockFetch.mockRejectedValueOnce(error);
      await expect(observed().getBudgets()).rejects.toThrow();
      expect(calls).toEqual([
        {
          method: 'GET',
          path: '/budgets',
          durationMs: expect.any(Number),
          outcome,
          error,
        },
      ]);
    });

    it('an answer that is not JSON is reported and thrown without a piece of it', async () => {
      mockFetch.mockResolvedValueOnce(textResponse('{"data": Corner Shop', { status: 200 }));
      await expect(observed().getBudgets()).rejects.toThrow(
        /^YNAB API sent an answer that could not be read$/
      );
      expect(calls).toMatchObject([{ status: 200, outcome: 'unreadable' }]);
      expect(calls[0]).not.toHaveProperty('error');
    });

    it('a body that never finishes is a timeout', async () => {
      const response = jsonResponse({ data: {} });
      jest.spyOn(response, 'json').mockRejectedValue(new DOMException('aborted', 'TimeoutError'));
      mockFetch.mockResolvedValueOnce(response);
      await expect(observed().getBudgets()).rejects.toThrow('YNAB API request timed out after');
      expect(calls).toMatchObject([{ status: 200, outcome: 'timeout' }]);
    });

    it('an observer that throws does not turn a request that worked into a failure', async () => {
      const c = new YnabClient({
        accessToken: 't',
        onCall: () => {
          throw new Error('log');
        },
      });
      mockFetch.mockResolvedValueOnce(jsonResponse({ data: { budgets: [] } }));
      await expect(c.getBudgets()).resolves.toEqual({ budgets: [] });
    });
  });

  describe('resilience (timeout + 429 retry)', () => {
    function okBudgets(): Response {
      return jsonResponse({ data: { budgets: [] } });
    }
    function tooMany(retryAfter: string | null): Response {
      return textResponse('', {
        status: 429,
        headers: retryAfter === null ? {} : { 'Retry-After': retryAfter },
      });
    }

    it('passes an AbortSignal timeout to fetch', async () => {
      mockFetch.mockResolvedValueOnce(okBudgets());
      await client.getBudgets();
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
    });

    it('retries once on 429, sleeping Retry-After seconds', async () => {
      const slept: number[] = [];
      const c = new YnabClient({
        accessToken: 't',
        sleep: async (ms) => {
          slept.push(ms);
        },
      });
      mockFetch.mockResolvedValueOnce(tooMany('2')).mockResolvedValueOnce(okBudgets());
      await c.getBudgets();
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(slept).toEqual([2000]);
    });

    it('gives up after the second 429 with the standard error shape', async () => {
      const c = new YnabClient({ accessToken: 't', sleep: async () => {} });
      mockFetch.mockResolvedValueOnce(tooMany('1')).mockResolvedValueOnce(tooMany('1'));
      await expect(c.getBudgets()).rejects.toThrow(/YNAB API error \(429\)/);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('caps Retry-After at 60s and defaults to 1s when absent or invalid', async () => {
      const slept: number[] = [];
      const c = new YnabClient({
        accessToken: 't',
        sleep: async (ms) => {
          slept.push(ms);
        },
      });
      mockFetch.mockResolvedValueOnce(tooMany('999')).mockResolvedValueOnce(okBudgets());
      await c.getBudgets();
      mockFetch.mockResolvedValueOnce(tooMany(null)).mockResolvedValueOnce(okBudgets());
      await c.getBudgets();
      mockFetch.mockResolvedValueOnce(tooMany('soon')).mockResolvedValueOnce(okBudgets());
      await c.getBudgets();
      expect(slept).toEqual([60000, 1000, 1000]);
    });

    it('reports a timeout as a YNAB-branded error naming the limit', async () => {
      const c = new YnabClient({ accessToken: 't', timeoutMs: 1234 });
      const abort = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      mockFetch.mockRejectedValueOnce(abort);
      await expect(c.getBudgets()).rejects.toThrow('YNAB API request timed out after 1234ms');
    });

    it('does not retry non-429 errors', async () => {
      const c = new YnabClient({
        accessToken: 't',
        sleep: async () => {
          throw new Error('must not sleep');
        },
      });
      mockFetch.mockResolvedValueOnce(textResponse('boom', { status: 500 }));
      await expect(c.getBudgets()).rejects.toThrow('YNAB API error (500): boom');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('names a non-timeout fetch failure as YNAB, keeping the error as its cause', async () => {
      const networkError = new Error('getaddrinfo ENOTFOUND api.ynab.com');
      mockFetch.mockRejectedValueOnce(networkError);
      await expect(client.getBudgets()).rejects.toMatchObject({
        message: 'YNAB API could not be reached: getaddrinfo ENOTFOUND api.ynab.com',
        cause: networkError,
      });
    });

    it('retries once on 429 using the real default sleep when no sleep override is given', async () => {
      // No `sleep` in config — exercises the module's own defaultSleep fallback. A
      // sub-millisecond Retry-After keeps the real setTimeout wait effectively instant.
      const c = new YnabClient({ accessToken: 't' });
      mockFetch.mockResolvedValueOnce(tooMany('0.001')).mockResolvedValueOnce(okBudgets());
      await c.getBudgets();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  // The import route's retry rule reads this: only a refusal proves a create wrote nothing.
  describe('isYnabRefusal', () => {
    /** The error the REAL client throws for this fetch outcome, so the parser is tested against
     *  its producer, never against a hand-copied message. */
    async function thrownBy(outcome: () => void): Promise<unknown> {
      const c = new YnabClient({ accessToken: 't', timeoutMs: 1000, sleep: async () => {} });
      outcome();
      return c.getBudgets().then(
        () => undefined,
        (error: unknown) => error
      );
    }

    it.each([400, 503])('ynabErrorStatus reads %i from the error YNAB answered', async (status) => {
      const error = await thrownBy(() =>
        mockFetch.mockResolvedValueOnce(textResponse('{"error":{"detail":"no"}}', { status }))
      );
      expect(ynabErrorStatus(error)).toBe(status);
    });

    it('ynabErrorStatus is undefined for anything YNAB did not answer', () => {
      expect(ynabErrorStatus(new Error('YNAB API request timed out after 1000ms'))).toBeUndefined();
      expect(ynabErrorStatus('YNAB API error (400): no')).toBeUndefined();
      expect(ynabErrorStatus(undefined)).toBeUndefined();
    });

    it.each([400, 401, 404, 409, 422])('is true when YNAB answered %i', async (status) => {
      const error = await thrownBy(() =>
        mockFetch.mockResolvedValueOnce(textResponse('{"error":{"detail":"no"}}', { status }))
      );
      expect(isYnabRefusal(error)).toBe(true);
    });

    it('is true for a 429 that is still refused after the one retry', async () => {
      const error = await thrownBy(() =>
        mockFetch
          .mockResolvedValueOnce(textResponse('', { status: 429 }))
          .mockResolvedValueOnce(textResponse('', { status: 429 }))
      );
      expect(isYnabRefusal(error)).toBe(true);
    });

    it.each([500, 502, 503])('is false for a %i: YNAB may have applied it', async (status) => {
      const error = await thrownBy(() =>
        mockFetch.mockResolvedValueOnce(textResponse('boom', { status }))
      );
      expect(isYnabRefusal(error)).toBe(false);
    });

    it('is false for a timeout: the request may have reached YNAB', async () => {
      const error = await thrownBy(() =>
        mockFetch.mockRejectedValueOnce(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        )
      );
      expect(error).toBeInstanceOf(Error);
      expect(isYnabRefusal(error)).toBe(false);
    });

    it('is false for a network failure', async () => {
      const error = await thrownBy(() =>
        mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      );
      expect(isYnabRefusal(error)).toBe(false);
    });

    it('is false for anything that is not an error the client produced', () => {
      expect(isYnabRefusal(undefined)).toBe(false);
      expect(isYnabRefusal('YNAB API error (400): no')).toBe(false);
      expect(isYnabRefusal(new Error('upstream said YNAB API error (400): no'))).toBe(false);
    });
  });
});
