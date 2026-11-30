// @vitest-environment node
/**
 * The bulk route and rows an AI agent changed through the review MCP server (DECISIONS #131),
 * against the REAL session store on a temp directory (only the project root is mocked):
 *
 * - "Approve auto-categorized" never approves a row whose payee, category or memo is still the
 *   agent's, however confident its suggestion is (the review's blocker);
 * - an approving action refuses the whole request (409, nothing changed) when a row it would
 *   approve carries an agent revision the request does not name: a stale tab.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { session as makeSession, candidateRow, policyCategories } from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import type { SyncSession, SyncSessionCandidate } from '@sync/types';
import { routeRequest } from '@/lib/test-support/route-request';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { PATCH } from './route';

const file = () => path.join(current.root, 'data', 'sessions', 's1.json');
const bytes = () => readFile(file(), 'utf-8');
const seed = (s: SyncSession) => writeJsonAtomic(file(), s);
const statuses = async () =>
  Object.fromEntries(
    (JSON.parse(await bytes()) as SyncSession).newTransactions.map((r) => [r.rowId, r.reviewStatus])
  );

const GROCERIES = 'Variable Expenses / 🍎 Groceries';
const HISTORY = {
  categoryId: 'groceries',
  categoryName: GROCERIES,
  source: 'payee_history' as const,
  confidence: 'high' as const,
  reason: 'Used 9 times for this payee',
};

/** A row the sync categorized from YNAB history with high confidence. */
const trusted = (over: Partial<SyncSessionCandidate> = {}) =>
  candidateRow({
    payeeName: 'Example Market',
    memo: 'bank memo',
    categoryId: 'groceries',
    categoryName: GROCERIES,
    categorySuggestion: HISTORY,
    ...over,
  });

function callBulk(body: unknown) {
  return PATCH(
    routeRequest('/api/sessions/s1/transaction/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 's1' }) }
  );
}

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'bulk-agent-'));
  await mkdir(path.dirname(file()), { recursive: true });
});
afterEach(async () => {
  await rm(current.root, { recursive: true, force: true });
});

describe('approve-auto-categorized and rows an agent changed', () => {
  it('approves the untouched high-history row and leaves every row the agent owns a field of pending', async () => {
    await seed(
      makeSession({
        categories: policyCategories(),
        newTransactions: [
          trusted({ rowId: 'new-1' }),
          trusted({
            rowId: 'new-2',
            payeeName: 'Agent Payee',
            agentPayee: { value: 'Agent Payee', reason: 'r' },
            agentRevision: 1,
          }),
          trusted({
            rowId: 'new-3',
            memo: 'agent memo',
            agentMemo: { value: 'agent memo', reason: 'r' },
            agentRevision: 1,
          }),
        ],
      })
    );

    const res = await callBulk({
      action: 'approve-auto-categorized',
      agentRevisions: { 'new-2': 1, 'new-3': 1 },
    });

    expect(res.status).toBe(200);
    expect(await statuses()).toEqual({
      'new-1': 'approved',
      'new-2': 'pending',
      'new-3': 'pending',
    });
  });
});

describe('an approving bulk action needs the agent revision the person saw', () => {
  const agentRow = () =>
    trusted({
      rowId: 'new-2',
      categorySuggestion: { ...HISTORY, source: 'agent', confidence: 'low' },
      agentRevision: 2,
    });

  it.each([
    ['Approve All', { action: 'approve-categorized' }],
    ['approve-selected', { action: 'approve-selected', rowIds: ['new-1', 'new-2'] }],
  ])(
    '%s: refuses the whole request when a row it would approve changed (409, file untouched)',
    async (_l, body) => {
      await seed(
        makeSession({
          categories: policyCategories(),
          newTransactions: [trusted({ rowId: 'new-1' }), agentRow()],
        })
      );

      for (const agentRevisions of [undefined, {}, { 'new-2': 1 }]) {
        const before = await bytes();
        const res = await callBulk({ ...body, ...(agentRevisions ? { agentRevisions } : {}) });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe(STALE_ROW_MESSAGE);
        expect(await bytes()).toBe(before);
      }

      const res = await callBulk({ ...body, agentRevisions: { 'new-2': 2 } });
      expect(res.status).toBe(200);
      expect(await statuses()).toEqual({ 'new-1': 'approved', 'new-2': 'approved' });
    }
  );

  it('a session no agent touched approves as before, with no revisions sent', async () => {
    await seed(
      makeSession({
        categories: policyCategories(),
        newTransactions: [trusted({ rowId: 'new-1' }), trusted({ rowId: 'new-2' })],
      })
    );

    const res = await callBulk({ action: 'approve-categorized' });

    expect(res.status).toBe(200);
    expect(await statuses()).toEqual({ 'new-1': 'approved', 'new-2': 'approved' });
  });

  it('a skip needs no revision, and a row already approved is not judged again', async () => {
    await seed(
      makeSession({
        categories: policyCategories(),
        newTransactions: [
          trusted({ rowId: 'new-1', reviewStatus: 'approved', agentRevision: 5 }),
          agentRow(),
        ],
      })
    );

    expect((await callBulk({ action: 'skip-selected', rowIds: ['new-2'] })).status).toBe(200);
    expect(await statuses()).toEqual({ 'new-1': 'approved', 'new-2': 'skipped' });
  });

  it.each([
    ['not an object', ['new-1']],
    ['a negative revision', { 'new-1': -1 }],
    ['a fractional revision', { 'new-1': 1.5 }],
    ['a revision that is text', { 'new-1': '1' }],
  ])('refuses agentRevisions that is %s (400)', async (_l, agentRevisions) => {
    await seed(makeSession({ categories: policyCategories(), newTransactions: [trusted()] }));
    const res = await callBulk({ action: 'approve-categorized', agentRevisions });
    expect(res.status).toBe(400);
  });
});
