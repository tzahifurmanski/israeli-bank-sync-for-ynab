/**
 * The review server's tool layer (tools.ts) over a stub client that records every call. The
 * stub stands in for the app; `app-client.test.ts` covers the HTTP side, and the web scenario
 * suite runs this layer against the app's real routes.
 */
import { describe, expect, it } from '@jest/globals';
import { MAX_PROPOSALS_PER_CALL, TOOLS, handleToolCall, type ReviewToolClient } from './tools.js';
import {
  AppRequestError,
  AppUnreachableError,
  type ProposalFields,
  type ProposalMeta,
} from './app-client.js';
import type { ReconcileAccount, ReviewRow, ReviewSession, SessionSummary } from './app-types.js';
import {
  newRow,
  pendingUpdateRow,
  reconcileAccount,
  reviewSession,
  summary,
} from './test-support/fake-app.js';

const SESSION_ID = '2026-06-01T09-00-00_max_7101A';

interface ProposeCall {
  sessionId: string;
  rowId: string;
  fields: ProposalFields;
  meta: ProposalMeta;
}

function stubClient(
  options: {
    waiting?: SessionSummary[];
    session?: ReviewSession;
    propose?: (call: ProposeCall) => ReviewRow;
    listError?: Error;
    reconcile?: ReconcileAccount[];
    reconcileError?: Error;
  } = {}
) {
  const session = options.session ?? reviewSession();
  const calls = { list: 0, reconcile: 0, get: [] as string[], propose: [] as ProposeCall[] };
  const client: ReviewToolClient = {
    baseUrl: 'http://127.0.0.1:3141',
    listWaitingSessions: () => {
      calls.list += 1;
      if (options.listError) return Promise.reject(options.listError);
      return Promise.resolve(options.waiting ?? [summary()]);
    },
    getReconcileStatus: () => {
      calls.reconcile += 1;
      if (options.reconcileError) return Promise.reject(options.reconcileError);
      return Promise.resolve(options.reconcile ?? [reconcileAccount()]);
    },
    getSession: (id) => {
      calls.get.push(id);
      return Promise.resolve(session);
    },
    // async, so a throwing `options.propose` becomes a rejection, as a failed request would.
    proposeRow: async (sessionId, rowId, fields, meta) => {
      const call = { sessionId, rowId, fields, meta };
      calls.propose.push(call);
      return options.propose
        ? options.propose(call)
        : { ...newRow({ rowId }), ...(fields.payeeName ? { payeeName: fields.payeeName } : {}) };
    },
  };
  return { client, calls };
}

const textOf = (result: Awaited<ReturnType<typeof handleToolCall>>) =>
  (result.content[0] as { text: string }).text;
const jsonOf = (result: Awaited<ReturnType<typeof handleToolCall>>) =>
  JSON.parse(textOf(result)) as Record<string, unknown>;

describe('TOOLS', () => {
  it('is exactly the four review tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'review_list_sessions',
      'review_get_rows',
      'review_propose',
      'review_reconcile_status',
    ]);
  });

  it('review_reconcile_status is read-only, takes no input and names no other route', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(tool?.inputSchema.properties).toEqual({});
    for (const route of ['/sync', '/ynab']) expect(tool?.description).not.toContain(route);
  });

  it('annotates each one (decision 123): two read-only, one non-destructive idempotent writer, none open-world', () => {
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t.annotations]));
    expect(byName.review_list_sessions).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.review_get_rows).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.review_propose).toEqual({
      title: expect.any(String),
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    for (const tool of TOOLS) expect(typeof tool.annotations?.title).toBe('string');
  });

  it('review_propose accepts no review status, approval or split in its schema', () => {
    const tool = TOOLS.find((t) => t.name === 'review_propose');
    const items = (
      tool?.inputSchema.properties as {
        proposals: { items: { properties: object }; maxItems: number };
      }
    ).proposals;
    expect(Object.keys(items.items.properties).sort()).toEqual(
      ['categoryId', 'confidence', 'memo', 'payee', 'reason', 'rowId'].sort()
    );
    expect(items.maxItems).toBe(MAX_PROPOSALS_PER_CALL);
    expect(tool?.description).toContain('never approves');
  });
});

describe('review_reconcile_status', () => {
  it('lists states and balances and no rows', async () => {
    const { client, calls } = stubClient({
      reconcile: [
        reconcileAccount(),
        reconcileAccount({
          ynabAccountName: 'Amex - 7105 (S)',
          provider: 'amex',
          state: 'mismatch',
          differenceMilli: 23_500,
          liveClearedMilli: -100_000,
          lastReconciledAt: '2026-05-01T00:00:00.000Z',
          check: {
            checkedAt: '2026-06-01T09:31:00.000Z',
            providerBalanceMilli: -76_500,
            clearedInYnabNotAtSource: [{ description: 'EXMPL ROW', amount: -23_500 }],
          },
        }),
        reconcileAccount({
          ynabAccountName: 'Checking (OZ)',
          provider: 'oneZero',
          state: 'notChecked',
          differenceMilli: null,
          check: null,
        }),
      ],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    expect(result.isError).toBeUndefined();
    expect(calls.reconcile).toBe(1);
    expect(jsonOf(result)).toEqual({
      app: 'http://127.0.0.1:3141',
      accounts: [
        {
          ynabAccountName: 'Max - 7101 (A)',
          provider: 'max',
          state: 'matches',
          differenceMilli: 0,
          providerBalanceMilli: -250_000,
          liveClearedMilli: -250_000,
          checkedAt: '2026-06-01T09:30:00.000Z',
          reconciledAt: null,
          billingDate: null,
        },
        {
          ynabAccountName: 'Amex - 7105 (S)',
          provider: 'amex',
          state: 'mismatch',
          differenceMilli: 23_500,
          providerBalanceMilli: -76_500,
          liveClearedMilli: -100_000,
          checkedAt: '2026-06-01T09:31:00.000Z',
          reconciledAt: null,
          billingDate: null,
        },
        {
          ynabAccountName: 'Checking (OZ)',
          provider: 'oneZero',
          state: 'notChecked',
          differenceMilli: null,
          providerBalanceMilli: null,
          liveClearedMilli: -250_000,
          checkedAt: null,
          reconciledAt: null,
          billingDate: null,
        },
      ],
    });
    expect(textOf(result)).not.toContain('EXMPL ROW');
  });

  it('passes a reconciled account through with its reconciledAt, and no row lists', async () => {
    const { client } = stubClient({
      reconcile: [
        reconcileAccount({
          state: 'reconciled',
          differenceMilli: 0,
          reconciledAt: '2026-12-19T12:05:00.000Z',
          check: {
            checkedAt: '2026-12-19T12:00:00.000Z',
            providerBalanceMilli: -250_000,
            clearedInYnabNotAtSource: [{ description: 'EXMPL ROW', amount: -23_500 }],
          },
        }),
      ],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    expect(jsonOf(result)).toEqual({
      app: 'http://127.0.0.1:3141',
      accounts: [
        {
          ynabAccountName: 'Max - 7101 (A)',
          provider: 'max',
          state: 'reconciled',
          differenceMilli: 0,
          providerBalanceMilli: -250_000,
          liveClearedMilli: -250_000,
          checkedAt: '2026-12-19T12:00:00.000Z',
          reconciledAt: '2026-12-19T12:05:00.000Z',
          billingDate: null,
        },
      ],
    });
    expect(textOf(result)).not.toContain('EXMPL ROW');
  });

  it('takes the billing date from the account for a reconciled card with no check', async () => {
    const { client } = stubClient({
      reconcile: [
        reconcileAccount({
          provider: 'isracard',
          state: 'reconciled',
          differenceMilli: 0,
          reconciledAt: '2026-12-19T12:05:00.000Z',
          billingDate: '2026-12-12',
          check: null,
        }),
      ],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    const accounts = (jsonOf(result) as { accounts: Record<string, unknown>[] }).accounts;
    expect(accounts[0]).toMatchObject({ state: 'reconciled', billingDate: '2026-12-12' });
  });

  it('adds the billing date of the bill a card check compared, and nothing else of it', async () => {
    // The app's check carries more than the type names; a variable keeps those fields in.
    const check = {
      checkedAt: '2026-12-19T12:00:00.000Z',
      providerBalanceMilli: null,
      bill: { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_200_000 },
      billCandidates: [{ billingDate: '2026-11-12', amountMilli: 5_000 }],
      reconcileIds: [{ id: 'row-secret-id', amountMilli: -5_000 }],
    };
    const { client } = stubClient({
      reconcile: [reconcileAccount({ provider: 'isracard', check })],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    const accounts = (jsonOf(result) as { accounts: Record<string, unknown>[] }).accounts;
    expect(accounts[0]).toMatchObject({ billingDate: '2026-12-12' });
    expect(Object.keys(accounts[0] ?? {}).sort()).toEqual(
      [
        'billingDate',
        'checkedAt',
        'differenceMilli',
        'liveClearedMilli',
        'provider',
        'providerBalanceMilli',
        'reconciledAt',
        'state',
        'ynabAccountName',
      ].sort()
    );
    expect(textOf(result)).not.toContain('row-secret-id');
    expect(textOf(result)).not.toContain('1200000');
  });

  it('passes an account that waits for review through as it is', async () => {
    const { client } = stubClient({
      reconcile: [reconcileAccount({ state: 'waitingReview', differenceMilli: null })],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    const accounts = (jsonOf(result) as { accounts: Record<string, unknown>[] }).accounts;
    expect(accounts[0]).toMatchObject({ state: 'waitingReview', differenceMilli: null });
  });

  it('gives no provider balance for a reconciled card whose stored figure is not that bill’s', async () => {
    const bill = (billingDate: string) => ({ billingDate });
    const card = (over: Partial<ReconcileAccount>) =>
      reconcileAccount({
        provider: 'isracard',
        state: 'reconciled',
        billingDate: '2026-12-12',
        ...over,
      });
    const check = { checkedAt: '2026-12-19T12:00:00.000Z', providerBalanceMilli: -5_000 };
    const { client } = stubClient({
      reconcile: [
        card({ check: { ...check, bill: bill('2026-11-12') } }),
        card({ check: { ...check, bill: null } }),
        card({ check: { ...check, bill: bill('2026-12-12') } }),
        card({ state: 'matches', check: { ...check, bill: bill('2026-11-12') } }),
      ],
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    const accounts = (jsonOf(result) as { accounts: { providerBalanceMilli: number | null }[] })
      .accounts;
    expect(accounts.map((a) => a.providerBalanceMilli)).toEqual([null, null, -5_000, -5_000]);
  });

  it('names waitingReview and both balances a check can be made from', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.description).toContain('waitingReview');
    expect(tool?.description).toContain('rows waiting for review');
    expect(tool?.description).toContain('read by a check or by a sync');
  });

  it('names the three cases where a fresh check is not compared again', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.description).toContain('when YNAB cannot be read');
    expect(tool?.description).toContain('a card check stored without its bills');
    expect(tool?.description).toMatch(/except in three cases: [^;]*waitingReview[^;]*;/);
  });

  it('names reconciled among the states in the tool description', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.description).toContain('reconciled');
  });

  it('says a card reconciled by its bill is compared with YNAB’s rows up to the bill', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.description).toContain(
      "For a card reconciled by its bill, the state compares the card's bill with YNAB's rows up to it"
    );
  });

  it('says a recent check is compared with YNAB as it is now, and an older one is stale', () => {
    const tool = TOOLS.find((t) => t.name === 'review_reconcile_status');
    expect(tool?.description).toContain(
      'A check under a day old is compared with YNAB as it is now'
    );
    expect(tool?.description).toContain('an older one is reported as stale');
    expect(tool?.description).not.toContain('at the last balance check');
  });

  it('answers an isError with the app’s own text when it refuses', async () => {
    const { client } = stubClient({
      reconcileError: new AppRequestError(409, 'The accounts file needs a fix.'),
    });
    const result = await handleToolCall(client, 'review_reconcile_status', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Error: The accounts file needs a fix.');
  });
});

describe('review_list_sessions', () => {
  it('lists the waiting sessions with account, counts and status', async () => {
    const { client } = stubClient();
    const result = await handleToolCall(client, 'review_list_sessions', {});
    expect(result.isError).toBeUndefined();
    expect(jsonOf(result)).toEqual({
      app: 'http://127.0.0.1:3141',
      sessions: [
        {
          sessionId: SESSION_ID,
          account: 'Max - 7101 (A)',
          accountId: 'aa000001-0000-4000-8000-000000000001',
          provider: 'max',
          createdAt: '2026-06-01T09:00:00.000Z',
          status: 'pending_review',
          rowsWaiting: { new: 2, pendingUpdates: 1 },
        },
      ],
    });
  });

  it('answers an isError with the clear text when the app is not running', async () => {
    const { client } = stubClient({
      listError: new AppUnreachableError(
        'The Israeli Bank Sync for YNAB app is not running at http://127.0.0.1:3141.'
      ),
    });
    const result = await handleToolCall(client, 'review_list_sessions', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'Error: The Israeli Bank Sync for YNAB app is not running at http://127.0.0.1:3141.'
    );
  });
});

describe('review_get_rows', () => {
  it('returns a page of pending rows with the session and its categories', async () => {
    const { client, calls } = stubClient();
    const result = jsonOf(
      await handleToolCall(client, 'review_get_rows', { sessionId: SESSION_ID })
    );
    expect(result).toMatchObject({
      session: { sessionId: SESSION_ID, account: 'Max - 7101 (A)' },
      totalRows: 2,
      offset: 0,
      limit: 50,
      nextOffset: null,
    });
    expect((result.rows as Array<{ rowId: string }>).map((r) => r.rowId)).toEqual([
      'new-1',
      'upd-1',
    ]);
    expect(result.categories).toHaveLength(3);
    expect(calls.get).toEqual([SESSION_ID]);
  });

  it('pages, filters "all" and can leave the categories out', async () => {
    const session = reviewSession({
      newTransactions: [newRow(), newRow({ rowId: 'new-2', reviewStatus: 'approved' })],
    });
    const { client } = stubClient({ session });
    const result = jsonOf(
      await handleToolCall(client, 'review_get_rows', {
        sessionId: SESSION_ID,
        status: 'all',
        offset: 1,
        limit: 1,
        includeCategories: false,
      })
    );
    expect(result).toMatchObject({ totalRows: 3, offset: 1, limit: 1, nextOffset: 2 });
    expect(result.categories).toBeUndefined();
  });

  it('refuses a session that is not waiting, without reading it', async () => {
    const { client, calls } = stubClient({ waiting: [] });
    const result = await handleToolCall(client, 'review_get_rows', { sessionId: SESSION_ID });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('is not waiting for review');
    expect(calls.get).toEqual([]);
  });

  it.each([
    [{}, 'sessionId is required'],
    [{ sessionId: '../x' }, 'sessionId is required'],
    [{ sessionId: SESSION_ID, status: 'approved' }, 'status must be'],
    [{ sessionId: SESSION_ID, limit: 0 }, 'limit must be a whole number from 1 to 100'],
    [{ sessionId: SESSION_ID, limit: 101 }, 'limit must be'],
    [{ sessionId: SESSION_ID, offset: -1 }, 'offset must be'],
    [{ sessionId: SESSION_ID, offset: 1.5 }, 'offset must be'],
    [{ sessionId: SESSION_ID, includeCategories: 'yes' }, 'includeCategories must be'],
  ])('refuses bad input %j', async (args, message) => {
    const { client } = stubClient();
    const result = await handleToolCall(client, 'review_get_rows', args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(message);
  });
});

describe('review_propose', () => {
  const propose = (client: ReviewToolClient, proposals: unknown, sessionId: unknown = SESSION_ID) =>
    handleToolCall(client, 'review_propose', { sessionId, proposals });

  it('sends only the changed fields with the marker, and reports the row as written', async () => {
    const { client, calls } = stubClient();
    const result = await propose(client, [
      {
        rowId: 'new-1',
        payee: 'Example Market',
        categoryId: 'cat-groceries',
        memo: 'weekly shop',
        reason: 'Supermarket chain',
      },
    ]);

    expect(result.isError).toBeUndefined();
    expect(calls.propose).toEqual([
      {
        sessionId: SESSION_ID,
        rowId: 'new-1',
        fields: { payeeName: 'Example Market', categoryId: 'cat-groceries', memo: 'weekly shop' },
        meta: { reason: 'Supermarket chain', confidence: 'low' },
      },
    ]);
    const body = jsonOf(result);
    expect(body).toMatchObject({ proposed: 1, unchanged: 0, refused: 0, notSent: 0 });
    expect(body.results).toEqual([
      expect.objectContaining({
        rowId: 'new-1',
        outcome: 'proposed',
        changed: ['payee', 'categoryId', 'memo'],
        row: expect.objectContaining({ payee: 'Example Market', reviewStatus: 'pending' }),
      }),
    ]);
    expect(body.note).toContain('A person still reviews and approves every row');
  });

  it('passes medium confidence through, and sends nothing for a value the row already has', async () => {
    const { client, calls } = stubClient();
    const result = jsonOf(
      await propose(client, [
        { rowId: 'new-1', payee: 'EXMPL MKT 12', reason: 'same' },
        { rowId: 'upd-1', memo: 'card 7101', reason: 'Card', confidence: 'medium' },
      ])
    );
    expect(calls.propose).toEqual([
      expect.objectContaining({
        rowId: 'upd-1',
        fields: { memo: 'card 7101' },
        meta: { reason: 'Card', confidence: 'medium' },
      }),
    ]);
    expect(result).toMatchObject({ proposed: 1, unchanged: 1 });
  });

  it('refuses, without sending, a row that is not pending, a transfer, a split and an unknown category', async () => {
    const session = reviewSession({
      newTransactions: [
        newRow({ rowId: 'new-1', reviewStatus: 'approved' }),
        newRow({ rowId: 'new-2', transferPayeeId: 'tp-1' }),
        newRow({ rowId: 'new-3', splitLines: [{}, {}] }),
        newRow({ rowId: 'new-4' }),
      ],
      pendingUpdates: [pendingUpdateRow({ categoryLocked: true })],
    });
    const { client, calls } = stubClient({ session });
    const result = jsonOf(
      await propose(client, [
        { rowId: 'new-1', memo: 'm', reason: 'r' },
        { rowId: 'new-2', payee: 'P', reason: 'r' },
        { rowId: 'new-3', categoryId: 'cat-groceries', reason: 'r' },
        { rowId: 'new-4', categoryId: 'cat-unknown', reason: 'r' },
        { rowId: 'upd-1', categoryId: 'cat-groceries', reason: 'r' },
        { rowId: 'new-9', memo: 'm', reason: 'r' },
      ])
    );
    expect(calls.propose).toEqual([]);
    expect(result.refused).toBe(6);
    expect((result.results as Array<{ reason: string }>).map((r) => r.reason)).toEqual([
      'The row is approved: only a row still pending review takes a proposal',
      'The row is a transfer: its payee and category are not proposed',
      'The row is a split: it takes no single category',
      'Unknown category id: use one from the session list in review_get_rows',
      'The row is a split: it takes no single category',
      'No row with this rowId in the session',
    ]);
  });

  it("reports the app's refusal for that row and goes on with the next", async () => {
    const { client, calls } = stubClient({
      propose: (call) => {
        if (call.rowId === 'new-1') {
          throw new AppRequestError(
            400,
            '"Internal Master Category / Inflow: Ready to Assign" is income-only'
          );
        }
        return pendingUpdateRow();
      },
    });
    const result = jsonOf(
      await propose(client, [
        { rowId: 'new-1', categoryId: 'cat-rta', reason: 'r' },
        { rowId: 'upd-1', memo: 'card 7101', reason: 'r' },
      ])
    );
    expect(calls.propose).toHaveLength(2);
    expect(result).toMatchObject({ proposed: 1, refused: 1 });
    expect(result.results).toEqual([
      {
        rowId: 'new-1',
        outcome: 'refused',
        reason: '"Internal Master Category / Inflow: Ready to Assign" is income-only',
      },
      expect.objectContaining({ rowId: 'upd-1', outcome: 'proposed', changed: ['memo'] }),
    ]);
  });

  it('stops sending once the app stops answering, and says which rows were not sent', async () => {
    const session = reviewSession({
      newTransactions: [newRow(), newRow({ rowId: 'new-2' }), newRow({ rowId: 'new-3' })],
    });
    const { client, calls } = stubClient({
      session,
      propose: (call) => {
        if (call.rowId === 'new-2')
          throw new AppUnreachableError('The Israeli Bank Sync for YNAB app is not running.');
        return newRow({ rowId: call.rowId, memo: 'm' });
      },
    });
    const result = jsonOf(
      await propose(client, [
        { rowId: 'new-1', memo: 'm', reason: 'r' },
        { rowId: 'new-2', memo: 'm', reason: 'r' },
        { rowId: 'new-3', memo: 'm', reason: 'r' },
      ])
    );
    expect(calls.propose.map((c) => c.rowId)).toEqual(['new-1', 'new-2']);
    expect(result).toMatchObject({ proposed: 1, notSent: 2 });
    expect((result.results as Array<{ outcome: string }>).map((r) => r.outcome)).toEqual([
      'proposed',
      'not sent',
      'not sent',
    ]);
  });

  it('refuses a session that is not waiting, before reading or writing it', async () => {
    const { client, calls } = stubClient({ waiting: [summary({ id: 'other' })] });
    const result = await propose(client, [{ rowId: 'new-1', memo: 'm', reason: 'r' }]);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('is not waiting for review');
    expect(calls.get).toEqual([]);
    expect(calls.propose).toEqual([]);
  });

  it(`refuses more than ${MAX_PROPOSALS_PER_CALL} rows in one call, sending nothing`, async () => {
    const { client, calls } = stubClient();
    const many = Array.from({ length: MAX_PROPOSALS_PER_CALL + 1 }, (_, i) => ({
      rowId: `new-${i + 1}`,
      memo: 'm',
      reason: 'r',
    }));
    const result = await propose(client, many);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`At most ${MAX_PROPOSALS_PER_CALL} proposals per call`);
    expect(calls.list).toBe(0);
    expect(calls.propose).toEqual([]);
  });

  it.each([
    ['an approval', { rowId: 'new-1', memo: 'm', reason: 'r', approve: true }, 'approve'],
    ['a review status', { rowId: 'new-1', reason: 'r', reviewStatus: 'approved' }, 'reviewStatus'],
    ['a split', { rowId: 'new-1', reason: 'r', splitLines: [] }, 'splitLines'],
    ['a transfer', { rowId: 'new-1', reason: 'r', transferAccountId: 'a' }, 'transferAccountId'],
  ])(
    'refuses a proposal carrying %s, naming the field and sending nothing',
    async (_l, entry, key) => {
      const { client, calls } = stubClient();
      const result = await propose(client, [entry]);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(`does not take (${key})`);
      expect(calls.propose).toEqual([]);
    }
  );

  it.each([
    [[], 'proposals must be a non-empty array'],
    ['nope', 'proposals must be a non-empty array'],
    [['x'], 'proposals[0] must be an object'],
    [[{ memo: 'm', reason: 'r' }], 'proposals[0].rowId is required'],
    [[{ rowId: 'a/b', memo: 'm', reason: 'r' }], 'proposals[0].rowId is required'],
    [
      [
        { rowId: 'new-1', memo: 'm', reason: 'r' },
        { rowId: 'new-1', memo: 'n', reason: 'r' },
      ],
      'proposals[1].rowId new-1 appears twice',
    ],
    [[{ rowId: 'new-1', reason: 'r' }], 'must set at least one of payee, categoryId and memo'],
    [[{ rowId: 'new-1', memo: 'm' }], 'proposals[0].reason is required'],
    [[{ rowId: 'new-1', memo: 'm', reason: '  ' }], 'proposals[0].reason must not be blank'],
    [[{ rowId: 'new-1', payee: ' ', reason: 'r' }], 'proposals[0].payee must not be blank'],
    [[{ rowId: 'new-1', payee: 'x'.repeat(201), reason: 'r' }], 'at most 200 characters'],
    [[{ rowId: 'new-1', memo: 'x'.repeat(501), reason: 'r' }], 'at most 500 characters'],
    [[{ rowId: 'new-1', memo: 7, reason: 'r' }], 'proposals[0].memo must be a string'],
    [[{ rowId: 'new-1', memo: 'm', reason: 'r', confidence: 'high' }], 'must be "low" or "medium"'],
  ])('refuses %j', async (proposals, message) => {
    const { client, calls } = stubClient();
    const result = await propose(client, proposals);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(message);
    expect(calls.propose).toEqual([]);
  });

  it.each(['', '   '])(
    'refuses an empty or whitespace-only memo %j: a proposal never clears the bank memo',
    async (memo) => {
      const { client, calls } = stubClient({
        session: reviewSession({ newTransactions: [newRow({ memo: 'old' })] }),
      });
      const result = await propose(client, [{ rowId: 'new-1', memo, reason: 'No memo needed' }]);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('proposals[0].memo must not be blank');
      expect(calls.propose).toEqual([]);
    }
  );

  it.each([
    ['NUL', '\u0000'],
    ['a newline', '\n'],
    ['a tab', '\t'],
    ['DEL', '\u007f'],
    ['a C1 control', '\u009b'],
    ['LINE SEPARATOR', ' '],
    ['RIGHT-TO-LEFT OVERRIDE', '‮'],
    ['FIRST STRONG ISOLATE', '⁨'],
  ])('refuses %s in the payee, the memo and the reason, sending nothing', async (_l, ch) => {
    for (const entry of [
      { rowId: 'new-1', payee: `Shop${ch}`, reason: 'r' },
      { rowId: 'new-1', memo: `memo${ch}`, reason: 'r' },
      { rowId: 'new-1', memo: 'memo', reason: `why${ch}` },
    ]) {
      const { client, calls } = stubClient();
      const result = await propose(client, [entry]);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('control characters or direction overrides');
      expect(calls.propose).toEqual([]);
    }
  });

  it('sends plain Hebrew with the ordinary direction marks U+200E and U+200F', async () => {
    const { client, calls } = stubClient();
    const payee = 'סופר דוגמה‏';
    const memo = '‎כרטיס 7101';
    const reason = 'רשת סופרמרקטים';
    await propose(client, [{ rowId: 'new-1', payee, memo, reason }]);
    expect(calls.propose[0]).toMatchObject({
      fields: { payeeName: payee, memo },
      meta: { reason },
    });
  });
});

describe('handleToolCall — anything else', () => {
  it('refuses an unknown tool, approve and import included', async () => {
    const { client, calls } = stubClient();
    for (const name of ['review_approve', 'review_import', 'ynab_create_transactions']) {
      const result = await handleToolCall(client, name, {});
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`Error: Unknown tool: ${name}`);
    }
    expect(calls.list).toBe(0);
  });

  it('turns an unexpected failure into an isError result', async () => {
    const { client } = stubClient({ listError: new Error('boom') });
    const result = await handleToolCall(client, 'review_list_sessions', undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Error: boom');
  });
});
