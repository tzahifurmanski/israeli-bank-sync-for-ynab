// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { resetSessionStore } from './test-support/session-store';
import { candidateRow, session, itemAt } from '@sync/test-support';

beforeEach(() => resetSessionStore());
afterEach(() => vi.restoreAllMocks());

const store = () => useSessionStore.getState();

const respond = (status: number, body?: unknown, jsonThrows = false) => {
  global.fetch = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (jsonThrows) throw new SyntaxError('Unexpected token <');
      return body;
    },
  })) as unknown as typeof fetch;
};

describe('a refused row edit says why', () => {
  const open = () =>
    useSessionStore.setState({
      activeSession: session({ newTransactions: [candidateRow({ rowId: 'new-1', memo: null })] }),
    });

  it("single row: a 409 shows the server's sentence and the row is reverted", async () => {
    open();
    respond(409, { error: 'This review is finished' });

    await store().updateTransaction('s1', 'new-1', { memo: 'x' });

    expect(store().notification).toContain('This review is finished');
    expect(store().notification).toContain('reverted');
    expect(store().activeSession!.newTransactions[0]?.memo).toBeNull();
  });

  it('single row: a non-JSON 500 keeps the status wording', async () => {
    open();
    respond(500, undefined, true);

    await store().updateTransaction('s1', 'new-1', { memo: 'x' });

    expect(store().notification).toContain('Failed to update transaction: 500');
    expect(store().activeSession!.newTransactions[0]?.memo).toBeNull();
  });

  it('single row: a body with no error string keeps the status wording', async () => {
    open();
    respond(500, { nope: 1 });

    await store().updateTransaction('s1', 'new-1', { memo: 'x' });

    expect(store().notification).toContain('Failed to update transaction: 500');
  });

  it('single row: the income-only refusal, which quotes a client-sent name, is NOT surfaced', async () => {
    open();
    respond(400, {
      error: '"<b>evil</b>" is income-only — a negative transaction cannot use it.',
      problems: [{ kind: 'disallowed_category' }],
    });

    await store().updateTransaction('s1', 'new-1', { memo: 'x' });

    expect(store().notification).not.toContain('evil');
    expect(store().notification).toContain('Failed to update transaction: 400');
  });

  it("bulk: a 409 shows the server's sentence and the rows are reverted", async () => {
    useSessionStore.setState({
      activeSession: session({ newTransactions: [candidateRow({ rowId: 'new-1' })] }),
      selectedRows: new Set(['new-1']),
    });
    respond(409, { error: 'This review is finished' });

    await store().bulkSkipSelected('s1');

    expect(store().notification).toContain('This review is finished');
    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
  });

  it('bulk: a non-JSON 500 keeps the status wording', async () => {
    useSessionStore.setState({
      activeSession: session({ newTransactions: [candidateRow({ rowId: 'new-1' })] }),
      selectedRows: new Set(['new-1']),
    });
    respond(500, undefined, true);

    await store().bulkSkipSelected('s1');

    expect(store().notification).toContain('Bulk update failed: 500');
  });
});

describe('client bulk actions leave an imported row alone, as the server does', () => {
  const rows = () => [
    candidateRow({ rowId: 'new-1', categoryId: 'c1', reviewStatus: 'imported' }),
    candidateRow({ rowId: 'new-2', categoryId: 'c1', reviewStatus: 'pending' }),
  ];
  const statuses = () => store().activeSession!.newTransactions.map((r) => r.reviewStatus);
  const sentBody = () => {
    const call = itemAt(vi.mocked(global.fetch).mock.calls, 0);
    return JSON.parse((call[1] as { body: string }).body) as unknown;
  };

  it.each([
    ['bulkSkipSelected', ['imported', 'skipped'], { action: 'skip-selected' }],
    ['bulkApproveSelected', ['imported', 'approved'], { action: 'approve-selected' }],
  ] as const)('%s', async (action, expected, bodyBase) => {
    useSessionStore.setState({
      activeSession: session({ status: 'partially_imported', newTransactions: rows() }),
      selectedRows: new Set(['new-1', 'new-2']),
    });
    respond(200, { updated: 1 });

    await store()[action]('s1');

    expect(statuses()).toEqual(expected);
    expect(sentBody()).toEqual({ ...bodyBase, rowIds: ['new-1', 'new-2'] });
  });

  it.each([
    ['bulkSkipSelectedReview', 'skipped'],
    ['bulkApproveSelectedReview', 'approved'],
  ] as const)('%s (set mode)', async (action, flipped) => {
    useSessionStore.setState({
      activeSessions: [session({ status: 'partially_imported', newTransactions: rows() })],
      selectedRows: new Set(['s1::new-1', 's1::new-2']),
    });
    respond(200, { updated: 1 });

    await store()[action]();

    expect(
      useSessionStore.getState().activeSessions[0]?.newTransactions.map((r) => r.reviewStatus)
    ).toEqual(['imported', flipped]);
  });
});
