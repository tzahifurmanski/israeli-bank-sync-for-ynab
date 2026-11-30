// @vitest-environment node
/**
 * Scenario: an AI agent proposes through the review MCP server; a person still decides
 * (DECISIONS #131).
 *
 * The review server's own client and tool layer (`mcp-servers/review/src`) talk over a real
 * loopback socket to the app's real request path: the proxy, then the route handlers with their
 * `requireSameOrigin`, `mutateSession` and `applyRowPatch` (`harness/loopback-app.ts`). The sync,
 * the session file, the import and the alias capture are production code; only the project root
 * and YNAB are mocked, as in every scenario.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import path from 'node:path';
import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { bulk, patchRow, importSession } from './harness/routes';
import { SEED_SUPERPHARM_HISTORY } from './harness/fixtures';
import { serveRoutesOnLoopback, type LoopbackApp } from './harness/loopback-app';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { AGENT_MESSAGES, FINISHED_MESSAGE } from '@/lib/row-patch';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import { AppRequestError, ReviewAppClient } from '@review-mcp/app-client';
import { handleToolCall } from '@review-mcp/tools';
import type { ImportRouteResponse, SyncSessionCandidate } from '@sync/types';
import { itemAt } from '@sync/test-support';

const GROCERIES = 'Everyday / 🍎 Groceries';
const DINING = 'Everyday / Going out/Dining Out';

type ToolResult = Awaited<ReturnType<typeof handleToolCall>>;
const textOf = (r: ToolResult) => (r.content[0] as { text: string }).text;
const jsonOf = <T = Record<string, unknown>>(r: ToolResult) => JSON.parse(textOf(r)) as T;

interface ProposeResult {
  proposed: number;
  refused: number;
  results: Array<{ rowId: string; outcome: string; reason?: string }>;
}

/** What the client threw, or a failure when it did not throw. */
async function thrown(call: () => Promise<unknown>): Promise<Error> {
  try {
    await call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to throw');
}

describe('scenario: an agent proposes through the review MCP server, and a person still decides', () => {
  let s: Scenario;
  let app: LoopbackApp;
  let client: ReviewAppClient;

  beforeEach(async () => {
    s = await makeScenario(current);
    app = await serveRoutesOnLoopback();
    client = new ReviewAppClient(app.url);
  });

  afterEach(async () => {
    await app.close();
    await cleanupScenario(s);
  });

  const call = (name: string, args: unknown) => handleToolCall(client, name, args);
  const row = async (sessionId: string, rowId: string) =>
    (await s.readSession(sessionId)).newTransactions.find(
      (r) => r.rowId === rowId
    ) as SyncSessionCandidate;

  /** A person's approval as the review screen sends it: with the agent revision it rendered. */
  const approveAsShown = async (sessionId: string, rowId: string) => {
    const shown = await row(sessionId, rowId);
    return patchRow(sessionId, rowId, {
      reviewStatus: 'approved',
      ...(shown.agentRevision ? { agentRevision: shown.agentRevision } : {}),
    });
  };

  /** Every request passed both guards and was one of the three the server may send. */
  function expectOnlyAllowedRequests() {
    expect(app.requests.length).toBeGreaterThan(0);
    expect(app.requests.filter((r) => !r.passedProxy || r.status === 403)).toEqual([]);
    const allowed = [
      /^GET \/api\/sessions\?waiting=1$/,
      /^GET \/api\/sessions\/[A-Za-z0-9_-]+$/,
      /^PATCH \/api\/sessions\/[A-Za-z0-9_-]+\/transaction\/[A-Za-z0-9_-]+$/,
    ];
    const lines = app.requests.map((r) => `${r.method} ${r.path}`);
    expect(lines.filter((line) => !allowed.some((re) => re.test(line)))).toEqual([]);
  }

  it('lands a proposal on a pending row, leaves it pending, and imports only what a person approved', async () => {
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -50, description: 'EXMPL MKT 12', identifier: '9101' }),
      bankRow({
        date: '2026-05-07',
        amount: -80,
        description: 'CORNER DELI 4',
        identifier: '9102',
      }),
      bankRow({ date: '2026-05-08', amount: -20, description: 'KIOSK 7', identifier: '9103' }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);

    // The agent finds the session and reads its rows and categories, through both guards.
    const listed = jsonOf<{ sessions: Array<{ sessionId: string; rowsWaiting: unknown }> }>(
      await call('review_list_sessions', {})
    );
    expect(listed.sessions).toEqual([
      expect.objectContaining({ sessionId, rowsWaiting: { new: 3, pendingUpdates: 0 } }),
    ]);
    const page = jsonOf<{
      rows: Array<{ rowId: string; editable: boolean }>;
      categories: Array<{ id: string; name: string }>;
    }>(await call('review_get_rows', { sessionId }));
    expect(page.rows.map((r) => [r.rowId, r.editable])).toEqual([
      ['new-1', true],
      ['new-2', true],
      ['new-3', true],
    ]);
    expect(page.categories).toEqual(
      expect.arrayContaining([{ id: 'cat-groceries', name: GROCERIES, group: 'Everyday' }])
    );

    // It proposes on all three; the app refuses the income-only category on the expense.
    const proposed = jsonOf<ProposeResult>(
      await call('review_propose', {
        sessionId,
        proposals: [
          {
            rowId: 'new-1',
            payee: 'Example Market',
            categoryId: 'cat-groceries',
            memo: 'weekly shop',
            reason: 'A supermarket chain',
          },
          { rowId: 'new-2', payee: 'Corner Deli', categoryId: 'cat-dining', reason: 'A deli' },
          { rowId: 'new-3', categoryId: 'cat-rta', reason: 'Wrong on purpose' },
        ],
      })
    );
    expect(proposed).toMatchObject({ proposed: 2, refused: 1 });
    expect(proposed.results[2]).toEqual({
      rowId: 'new-3',
      outcome: 'refused',
      reason:
        '"Internal Master Category / Inflow: Ready to Assign" is income-only — a negative transaction cannot use it. Pick another category.',
    });

    // On disk: the agent's values, recorded as the agent's, and every row still pending.
    expect(await row(sessionId, 'new-1')).toMatchObject({
      payeeName: 'Example Market',
      categoryId: 'cat-groceries',
      categoryName: GROCERIES,
      memo: 'weekly shop',
      reviewStatus: 'pending',
      categorySuggestion: { source: 'agent', confidence: 'low', reason: 'A supermarket chain' },
      agentPayee: { value: 'Example Market', reason: 'A supermarket chain' },
      agentMemo: { value: 'weekly shop', reason: 'A supermarket chain' },
    });
    expect(await row(sessionId, 'new-2')).toMatchObject({
      payeeName: 'Corner Deli',
      categoryName: DINING,
      reviewStatus: 'pending',
    });
    expect((await row(sessionId, 'new-3')).categoryId).toBeNull();

    // A person approves only new-2. The import sends only new-2: an agent's proposal alone never
    // reaches YNAB.
    expect((await approveAsShown(sessionId, 'new-2')).status).toBe(200);
    const imported = await importSession<ImportRouteResponse>(sessionId);
    expect(imported.body.created).toBe(1);
    expect(s.ynab.created().map((t) => [t.payee_name, t.category_id])).toEqual([
      ['Corner Deli', 'cat-dining'],
    ]);
    expect((await row(sessionId, 'new-1')).reviewStatus).toBe('pending');
    // The approved agent payee is not learned as an alias: a person did not choose that name.
    expect(await s.exists('config/payee-aliases.json')).toBe(false);

    // The session is finished: the tool refuses it, and the app refuses the request itself.
    const after = await call('review_propose', {
      sessionId,
      proposals: [{ rowId: 'new-1', memo: 'late', reason: 'r' }],
    });
    expect(after.isError).toBe(true);
    expect(textOf(after)).toContain('is not waiting for review');
    const direct = await thrown(() =>
      client.proposeRow(sessionId, 'new-1', { memo: 'late' }, { reason: 'r', confidence: 'low' })
    );
    expect(direct).toBeInstanceOf(AppRequestError);
    expect(direct.message).toBe(FINISHED_MESSAGE);
    expect((await row(sessionId, 'new-1')).memo).toBe('weekly shop');

    expectOnlyAllowedRequests();
  });

  it('is refused on an approved row and on an imported row of a still-open session, by the tool and by the app', async () => {
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -50, description: 'EXMPL MKT 12', identifier: '9201' }),
      bankRow({
        date: '2026-05-07',
        amount: -80,
        description: 'CORNER DELI 4',
        identifier: '9202',
      }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);
    await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-groceries',
      categoryName: GROCERIES,
      reviewStatus: 'approved',
    });

    const onApproved = jsonOf<ProposeResult>(
      await call('review_propose', {
        sessionId,
        proposals: [{ rowId: 'new-1', categoryId: 'cat-dining', reason: 'r' }],
      })
    );
    expect(onApproved.results[0]).toMatchObject({ outcome: 'refused' });
    const directApproved = await thrown(() =>
      client.proposeRow(sessionId, 'new-1', { memo: 'm' }, { reason: 'r', confidence: 'low' })
    );
    expect(directApproved.message).toBe(AGENT_MESSAGES.notPending);
    expect(await row(sessionId, 'new-1')).toMatchObject({
      categoryId: 'cat-groceries',
      memo: null,
      reviewStatus: 'approved',
    });

    // An imported row in a session that is still open (a partial import), set up on disk.
    const session = await s.readSession(sessionId);
    session.status = 'partially_imported';
    itemAt(session.newTransactions, 1).reviewStatus = 'imported';
    await writeJsonAtomic(path.join(s.sessionsDir, `${sessionId}.json`), session);

    const onImported = jsonOf<ProposeResult>(
      await call('review_propose', {
        sessionId,
        proposals: [{ rowId: 'new-2', payee: 'Corner Deli', reason: 'r' }],
      })
    );
    expect(onImported.results[0]).toMatchObject({ outcome: 'refused' });
    expect(onImported.results[0]?.reason).toContain('imported');
    const directImported = await thrown(() =>
      client.proposeRow(sessionId, 'new-2', { payeeName: 'X' }, { reason: 'r', confidence: 'low' })
    );
    expect(directImported.message).toBe('This transaction is already imported');
    expect((await row(sessionId, 'new-2')).payeeName).toBe('CORNER DELI 4');

    expectOnlyAllowedRequests();
  });

  it("never learns an agent's payee as an alias, but learns one a person changed", async () => {
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -12, description: 'KIOSK 7', identifier: '9301' }),
      bankRow({ date: '2026-05-07', amount: -18, description: 'BAKERY 3', identifier: '9302' }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);

    await call('review_propose', {
      sessionId,
      proposals: [
        { rowId: 'new-1', payee: 'Kiosk Seven', categoryId: 'cat-groceries', reason: 'A kiosk' },
        { rowId: 'new-2', payee: 'Bakery Three', categoryId: 'cat-groceries', reason: 'A bakery' },
      ],
    });
    // A person changes the agent's payee on new-2, then approves both rows.
    await patchRow(sessionId, 'new-2', { payeeName: 'Bakery Number Three' });
    await approveAsShown(sessionId, 'new-1');
    await approveAsShown(sessionId, 'new-2');

    const imported = await importSession<ImportRouteResponse>(sessionId);

    expect(imported.body.created).toBe(2);
    const aliases = await s.readJson<{ aliases: Record<string, string> }>(
      'config/payee-aliases.json'
    );
    expect(aliases).toEqual({ aliases: { 'BAKERY 3': 'Bakery Number Three' } });
    expectOnlyAllowedRequests();
  });

  it('never lets "Approve auto-categorized" approve what an agent wrote on a high-history row', async () => {
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -50, description: 'Super-Pharm', identifier: '9401' }),
      bankRow({ date: '2026-05-07', amount: -60, description: 'Super-Pharm', identifier: '9402' }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);
    // Both rows come out of the sync trusted: YNAB history, high confidence.
    for (const rowId of ['new-1', 'new-2']) {
      expect((await row(sessionId, rowId)).categorySuggestion).toMatchObject({
        source: 'payee_history',
        confidence: 'high',
      });
    }

    await call('review_propose', {
      sessionId,
      proposals: [
        { rowId: 'new-1', payee: 'Super Pharm Outlet', memo: 'agent memo', reason: 'A branch' },
      ],
    });
    const result = await bulk<{ updated: number }>(sessionId, 'approve-auto-categorized');

    expect(result.status).toBe(200);
    expect((await row(sessionId, 'new-1')).reviewStatus).toBe('pending');
    expect((await row(sessionId, 'new-2')).reviewStatus).toBe('approved');
    // The history suggestion was for the bank's payee, not the agent's: no longer high.
    expect((await row(sessionId, 'new-1')).categorySuggestion?.confidence).toBe('low');
    expectOnlyAllowedRequests();
  });

  it("refuses a person's approval from a tab that has not seen the agent's proposal", async () => {
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -50, description: 'EXMPL MKT 12', identifier: '9501' }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);
    // The person's tab loaded the row before the agent proposed: it renders no revision.
    const seenBefore = (await row(sessionId, 'new-1')).agentRevision;
    expect(seenBefore).toBeUndefined();

    await call('review_propose', {
      sessionId,
      proposals: [
        { rowId: 'new-1', payee: 'Example Market', categoryId: 'cat-groceries', reason: 'r' },
      ],
    });
    const staleApprove = await patchRow<{ error: string }>(sessionId, 'new-1', {
      reviewStatus: 'approved',
    });

    expect(staleApprove.status).toBe(409);
    expect(staleApprove.body.error).toBe(STALE_ROW_MESSAGE);
    expect((await row(sessionId, 'new-1')).reviewStatus).toBe('pending');
    // After the reload the screen shows the agent's row, revision included, and the approval lands.
    expect((await approveAsShown(sessionId, 'new-1')).status).toBe(200);
    expect((await row(sessionId, 'new-1')).reviewStatus).toBe('approved');
  });
});
