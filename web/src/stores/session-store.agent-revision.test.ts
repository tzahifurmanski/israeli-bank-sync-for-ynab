// @vitest-environment node
/**
 * The review screen's side of the stale-tab guard (DECISIONS #131). A person's tab can show a row
 * as it was before an AI agent proposed on it through the review MCP server. So:
 *
 * - every approval of a row carries the agent revision the screen rendered (`agentRevision` on a
 *   row PATCH, `agentRevisions` on a bulk PATCH), and the server refuses a mismatch with a fixed
 *   409 (`STALE_ROW_MESSAGE`);
 * - on that 409 the store reloads the session, so the row shows what the agent wrote, Agent chips
 *   included, before anyone approves it;
 * - `refreshLoadedSessions` (the window-focus refresh) reloads every session on screen without a
 *   loading state and keeps the filter and the selection, and waits while a write is in flight.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { resetSessionStore } from './test-support/session-store';
import { candidateRow, policyCategories, session as sess } from '@sync/test-support';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import type { SyncSession, SyncSessionCandidate } from '@sync/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), dismiss: vi.fn(), error: vi.fn() } }));

const GROCERIES = 'Variable Expenses / 🍎 Groceries';
const categorized = (over: Partial<SyncSessionCandidate> = {}) =>
  candidateRow({ categoryId: 'groceries', categoryName: GROCERIES, ...over });

interface Recorded {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

/**
 * A fetch stub over a server-side copy of each session: GETs answer the server copy, PATCHes are
 * recorded and answered by `answer` (default 200).
 */
function stubServer(
  serverSessions: SyncSession[],
  answer: (req: Recorded) => { status: number; body: unknown } = () => ({ status: 200, body: {} })
) {
  const byId = new Map(serverSessions.map((s) => [s.id, s]));
  const requests: Recorded[] = [];
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const req: Recorded = {
      method,
      url,
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    requests.push(req);
    if (method === 'GET') {
      const id = url.replace('/api/sessions/', '');
      const s = byId.get(id);
      return {
        ok: !!s,
        status: s ? 200 : 404,
        json: async () => s,
      } as unknown as Response;
    }
    const { status, body } = answer(req);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { requests, byId };
}

const stale = () => ({ status: 409, body: { error: STALE_ROW_MESSAGE } });
const store = () => useSessionStore.getState();

beforeEach(() => resetSessionStore());
afterEach(() => vi.restoreAllMocks());

describe('a single approval carries the agent revision the screen rendered', () => {
  it('sends agentRevision for a row an agent changed, and nothing extra for any other row', async () => {
    const local = sess({
      id: 's1',
      categories: policyCategories(),
      newTransactions: [
        categorized({ rowId: 'new-1', agentRevision: 2 }),
        categorized({ rowId: 'new-2' }),
      ],
    });
    useSessionStore.setState({ activeSession: local });
    const { requests } = stubServer([local]);

    await store().updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });
    await store().updateTransaction('s1', 'new-2', { reviewStatus: 'approved' });
    await store().updateTransaction('s1', 'new-1', { memo: 'not an approval' });

    const patches = requests.filter((r) => r.method === 'PATCH').map((r) => r.body);
    expect(patches[0]).toEqual({ reviewStatus: 'approved', agentRevision: 2 });
    expect(patches[1]).toEqual({ reviewStatus: 'approved' });
    expect(patches[2]).toEqual({ memo: 'not an approval' });
  });

  it("on the server's stale-row 409 it reloads the session, so the row shows the agent's values", async () => {
    const local = sess({
      id: 's1',
      categories: policyCategories(),
      newTransactions: [categorized({ rowId: 'new-1', payeeName: 'Old Name' })],
    });
    const server = sess({
      id: 's1',
      categories: policyCategories(),
      newTransactions: [
        categorized({
          rowId: 'new-1',
          payeeName: 'Agent Name',
          agentPayee: { value: 'Agent Name', reason: 'r' },
          agentRevision: 1,
        }),
      ],
    });
    useSessionStore.setState({ activeSession: local });
    const { requests } = stubServer([server], stale);

    await store().updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'PATCH /api/sessions/s1/transaction/new-1',
      'GET /api/sessions/s1',
    ]);
    const row = store().activeSession?.newTransactions[0];
    expect(row).toMatchObject({
      payeeName: 'Agent Name',
      reviewStatus: 'pending',
      agentRevision: 1,
    });
    expect(store().notification).toContain(STALE_ROW_MESSAGE);
  });

  it.each([
    ['is refused', { ok: false, status: 500 }],
    ['is not JSON', { ok: true, status: 200, json: () => Promise.reject(new Error('html')) }],
  ])('says that the row on screen is an old one when that reload %s', async (_what, answer) => {
    const local = sess({ id: 's1', newTransactions: [categorized({ rowId: 'new-1' })] });
    useSessionStore.setState({ activeSession: local });
    stubServer([local], stale);
    const patched = global.fetch;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PATCH' ? patched(url, init) : (answer as unknown as Response)
    );

    await store().updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });

    expect(store().notification).toMatch(
      /the row was reverted\..*still shows the old values.*reload the page/i
    );
    expect(store().activeSession).toEqual(local);
  });
});

describe('a bulk approval carries the agent revisions the screen rendered', () => {
  it('Approve All on the single-session screen sends every revision it holds (and none when it holds none)', async () => {
    const local = sess({
      id: 's1',
      categories: policyCategories(),
      newTransactions: [
        categorized({ rowId: 'new-1', agentRevision: 3 }),
        categorized({ rowId: 'new-2' }),
      ],
    });
    useSessionStore.setState({ activeSession: local });
    const { requests } = stubServer([local]);

    await store().bulkApproveCategorized('s1');

    expect(requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      action: 'approve-categorized',
      agentRevisions: { 'new-1': 3 },
    });
  });

  it('approve-selected on /review sends them per session, and a stale 409 reloads that session', async () => {
    const local = sess({
      id: 's1',
      ynabAccountId: 'acct-A',
      categories: policyCategories(),
      newTransactions: [categorized({ rowId: 'new-1' })],
    });
    const server = sess({
      ...local,
      newTransactions: [
        categorized({
          rowId: 'new-1',
          memo: 'agent memo',
          agentMemo: { value: 'agent memo', reason: 'r' },
          agentRevision: 1,
        }),
      ],
    });
    useSessionStore.setState({
      activeSessions: [local],
      reviewScope: ['acct-A'],
      selectedRows: new Set(['s1::new-1']),
    });
    const { requests } = stubServer([server], stale);

    await store().bulkApproveSelectedReview();

    expect(requests[0]).toMatchObject({
      method: 'PATCH',
      body: { action: 'approve-selected', rowIds: ['new-1'] },
    });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toContain('GET /api/sessions/s1');
    expect(store().activeSessions[0]?.newTransactions[0]).toMatchObject({
      memo: 'agent memo',
      reviewStatus: 'pending',
    });
  });
});

describe('a bulk approval refused as stale whose reload fails', () => {
  it('says both that the rows were reverted and that the screen is old', async () => {
    const local = sess({
      id: 's1',
      ynabAccountId: 'acct-A',
      categories: policyCategories(),
      newTransactions: [categorized({ rowId: 'new-1' })],
    });
    useSessionStore.setState({
      activeSessions: [local],
      reviewScope: ['acct-A'],
      selectedRows: new Set(['s1::new-1']),
    });
    stubServer([], stale);
    const patched = global.fetch;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? patched(url, init)
        : ({ ok: false, status: 500 } as unknown as Response)
    );

    await store().bulkApproveSelectedReview();

    expect(store().notification).toMatch(/those rows were reverted\..*still shows the old values/);
  });
});

describe('refreshLoadedSessions (the window-focus refresh)', () => {
  it('reloads every session on screen without a loading state, keeping filter and selection', async () => {
    const local = sess({ id: 's1', newTransactions: [categorized({ rowId: 'new-1' })] });
    const server = sess({
      id: 's1',
      newTransactions: [categorized({ rowId: 'new-1', payeeName: 'Agent Name', agentRevision: 1 })],
    });
    useSessionStore.setState({
      activeSessions: [local],
      selectedRows: new Set(['s1::new-1']),
      accountFilter: 'acct-1',
    });
    stubServer([server]);
    const seenLoading: boolean[] = [];
    const unsubscribe = useSessionStore.subscribe((s) => seenLoading.push(s.loading));

    await store().refreshLoadedSessions();
    unsubscribe();

    expect(store().activeSessions[0]?.newTransactions[0]?.payeeName).toBe('Agent Name');
    expect(store().selectedRows).toEqual(new Set(['s1::new-1']));
    expect(store().accountFilter).toBe('acct-1');
    expect(seenLoading.every((l) => !l)).toBe(true);
  });

  it('refreshes the single-session screen too, and does nothing with no session on screen', async () => {
    const server = sess({ id: 's1', newTransactions: [categorized({ payeeName: 'Fresh' })] });
    useSessionStore.setState({ activeSession: sess({ id: 's1' }) });
    const { requests } = stubServer([server]);

    await store().refreshLoadedSessions();
    expect(store().activeSession?.newTransactions[0]?.payeeName).toBe('Fresh');

    resetSessionStore();
    await store().refreshLoadedSessions();
    expect(requests).toHaveLength(1);
  });

  it('waits while a row edit is in flight, so it cannot overwrite the optimistic row', async () => {
    const local = sess({
      id: 's1',
      categories: policyCategories(),
      newTransactions: [categorized({ rowId: 'new-1' })],
    });
    useSessionStore.setState({ activeSession: local });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const requests: string[] = [];
    global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
      requests.push(`${init?.method ?? 'GET'} ${String(input)}`);
      if (init?.method === 'PATCH') await gate;
      return { ok: true, status: 200, json: async () => local } as unknown as Response;
    });

    const editing = store().updateTransaction('s1', 'new-1', { memo: 'typed' });
    await store().refreshLoadedSessions();
    release();
    await editing;

    expect(requests).toEqual(['PATCH /api/sessions/s1/transaction/new-1']);
    expect(store().activeSession?.newTransactions[0]?.memo).toBe('typed');
  });

  it('keeps the screen as it is when the reload fails', async () => {
    const local = sess({ id: 's1', newTransactions: [categorized({ payeeName: 'Kept' })] });
    useSessionStore.setState({ activeSession: local });
    stubServer([]);

    await store().refreshLoadedSessions();

    expect(store().activeSession).toEqual(local);
    expect(store().error).toBeNull();
  });
});
