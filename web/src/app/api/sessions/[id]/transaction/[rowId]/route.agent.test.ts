// @vitest-environment node
/**
 * The row PATCH's agent branch (DECISIONS #131) against the REAL session store on a real temp
 * directory (only the project root is mocked), the way `route.immutable.test.ts` tests the human
 * path. The review MCP server sends `agentProposal` beside a payee, a category and/or a memo; this
 * file holds what the server then refuses and what it records. A refusal leaves the file
 * byte-identical.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  session as makeSession,
  candidateRow,
  pendingRow,
  policyCategories,
  splitLine,
  RTA_ID,
} from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { agentOwnsMemo, agentOwnsPayee, STALE_ROW_MESSAGE } from '@sync/agent-proposal';
import type {
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
  SyncSessionStatus,
} from '@sync/types';
import { routeRequest } from '@/lib/test-support/route-request';
import { AGENT_MESSAGES, FINISHED_MESSAGE, UNCONFIRMED_EDIT_MESSAGE } from '@/lib/row-patch';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { PATCH } from './route';

const file = () => path.join(current.root, 'data', 'sessions', 's1.json');
const bytes = () => readFile(file(), 'utf-8');
const seed = (s: SyncSession) => writeJsonAtomic(file(), s);
const onDisk = async () => JSON.parse(await bytes()) as SyncSession;
const newRow = async (rowId = 'new-1') =>
  (await onDisk()).newTransactions.find((r) => r.rowId === rowId) as SyncSessionCandidate;
const updRow = async (rowId = 'upd-1') =>
  (await onDisk()).pendingUpdates.find((r) => r.rowId === rowId) as SyncSessionPendingUpdate;

const GROCERIES = 'Variable Expenses / 🍎 Groceries';
const AGENT = { reason: 'Supermarket chain', confidence: 'low' } as const;

function callPatch(body: unknown, rowId = 'new-1') {
  return PATCH(
    routeRequest(`/api/sessions/s1/transaction/${rowId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 's1', rowId }) }
  );
}

/** One open session: an expense `new-1`, an inflow `new-2`, a pending update `upd-1`. */
function openSession(over: Partial<SyncSession> = {}): SyncSession {
  return makeSession({
    categories: policyCategories(),
    newTransactions: [
      candidateRow({ rowId: 'new-1', payeeName: 'EXMPL MKT 12', memo: null }),
      candidateRow({
        rowId: 'new-2',
        provider: { date: '2026-02-03', amount: 500, description: 'SALARY', type: 'normal' },
        payeeName: 'SALARY',
      }),
    ],
    pendingUpdates: [pendingRow({ rowId: 'upd-1', payeeName: 'Pend' })],
    ...over,
  });
}

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'row-patch-agent-'));
  await mkdir(path.dirname(file()), { recursive: true });
});
afterEach(async () => {
  await rm(current.root, { recursive: true, force: true });
});

describe('agent proposal — what lands on a pending row', () => {
  it('sets the payee, the category (full name from the snapshot) and the memo, records each, and leaves the row pending', async () => {
    await seed(openSession());

    const res = await callPatch({
      payeeName: 'Example Market',
      categoryId: 'groceries',
      memo: 'weekly shop',
      agentProposal: AGENT,
    });

    expect(res.status).toBe(200);
    const row = await newRow();
    expect(row).toMatchObject({
      payeeName: 'Example Market',
      categoryId: 'groceries',
      categoryName: GROCERIES,
      memo: 'weekly shop',
      reviewStatus: 'pending',
      categorySuggestion: {
        categoryId: 'groceries',
        categoryName: GROCERIES,
        source: 'agent',
        confidence: 'low',
        reason: 'Supermarket chain',
      },
      agentPayee: { value: 'Example Market', reason: 'Supermarket chain' },
      agentMemo: { value: 'weekly shop', reason: 'Supermarket chain' },
    });
    expect(agentOwnsPayee(row)).toBe(true);
    expect(agentOwnsMemo(row)).toBe(true);
    // The response is the row as written, so the MCP server can report it.
    expect(await res.json()).toMatchObject({ rowId: 'new-1', reviewStatus: 'pending' });
  });

  it('works on a pending-update row too, at medium confidence', async () => {
    await seed(openSession());

    const res = await callPatch(
      { categoryId: 'groceries', agentProposal: { reason: 'r', confidence: 'medium' } },
      'upd-1'
    );

    expect(res.status).toBe(200);
    expect((await updRow()).categorySuggestion).toMatchObject({
      source: 'agent',
      confidence: 'medium',
    });
  });

  it('accepts income-only Ready to Assign on an inflow row', async () => {
    await seed(openSession());
    const res = await callPatch({ categoryId: RTA_ID, agentProposal: AGENT }, 'new-2');
    expect(res.status).toBe(200);
  });

  it('leaves a field whose value is unchanged alone and unmarked (the sync suggestion keeps its chip)', async () => {
    const history = {
      categoryId: 'groceries',
      categoryName: GROCERIES,
      source: 'payee_history' as const,
      confidence: 'high' as const,
      reason: 'Used 9 times',
    };
    await seed(
      openSession({
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            payeeName: 'Example Market',
            categoryId: 'groceries',
            categoryName: GROCERIES,
            categorySuggestion: history,
          }),
        ],
      })
    );

    const res = await callPatch({
      payeeName: 'Example Market',
      categoryId: 'groceries',
      agentProposal: AGENT,
    });

    expect(res.status).toBe(200);
    const row = await newRow();
    expect(row.categorySuggestion).toEqual(history);
    expect(row.agentPayee).toBeUndefined();
  });

  it('is idempotent: the same proposal twice leaves the same file', async () => {
    await seed(openSession());
    const body = { payeeName: 'Example Market', memo: 'm', agentProposal: AGENT };

    await callPatch(body);
    const once = await bytes();
    const again = await callPatch(body);

    expect(again.status).toBe(200);
    expect(await bytes()).toBe(once);
  });

  it("a person's later edit of the payee or memo makes it theirs (the marker no longer owns it)", async () => {
    await seed(openSession());
    await callPatch({ payeeName: 'Example Market', memo: 'm', agentProposal: AGENT });

    const human = await callPatch({ payeeName: 'Corner Shop', memo: 'mine' });

    expect(human.status).toBe(200);
    const row = await newRow();
    expect(agentOwnsPayee(row)).toBe(false);
    expect(agentOwnsMemo(row)).toBe(false);
  });
});

describe('agent proposal — refused, file untouched', () => {
  async function expectRefused(
    body: unknown,
    status: number,
    message: string,
    rowId = 'new-1',
    sessionOver: Partial<SyncSession> = {}
  ) {
    await seed(openSession(sessionOver));
    const before = await bytes();

    const res = await callPatch(body, rowId);

    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: string }).error).toBe(message);
    expect(await bytes()).toBe(before);
  }

  it.each(['approved', 'skipped'] as const)('on a %s row (409)', async (reviewStatus) => {
    await expectRefused(
      { memo: 'm', agentProposal: AGENT },
      409,
      AGENT_MESSAGES.notPending,
      'new-1',
      {
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus,
            categoryId: 'groceries',
            categoryName: GROCERIES,
          }),
        ],
      }
    );
  });

  it('on an imported row of a still-open session (409)', async () => {
    await expectRefused(
      { memo: 'm', agentProposal: AGENT },
      409,
      'This transaction is already imported',
      'upd-1',
      {
        status: 'partially_imported',
        pendingUpdates: [pendingRow({ rowId: 'upd-1', reviewStatus: 'imported' })],
      }
    );
  });

  it('on a row whose first import got no answer, before the agent branch (409, the same text as any edit)', async () => {
    await expectRefused(
      { memo: 'm', agentProposal: AGENT },
      409,
      UNCONFIRMED_EDIT_MESSAGE,
      'new-1',
      {
        status: 'partially_imported',
        newTransactions: [candidateRow({ rowId: 'new-1', createOutcomeUnknown: true })],
      }
    );
  });

  it.each(['imported', 'closed'] as const)('in a %s session (409)', async (status) => {
    await expectRefused({ memo: 'm', agentProposal: AGENT }, 409, FINISHED_MESSAGE, 'new-1', {
      status: status as SyncSessionStatus,
    });
  });

  it.each([
    ['a review status', { reviewStatus: 'approved' }],
    ['a category name of its own', { categoryName: 'Anything' }],
    ['a suggestion of its own', { categorySuggestion: null }],
    ['a split', { splitLines: [splitLine({ amount: -100000 })] }],
    ['a transfer target', { transferPayeeId: 'tp-1' }],
  ])('with %s beside it (400)', async (_label, extra) => {
    await expectRefused(
      { categoryId: 'groceries', agentProposal: AGENT, ...extra },
      400,
      AGENT_MESSAGES.fields
    );
  });

  it('with nothing to propose (400)', async () => {
    await expectRefused({ agentProposal: AGENT }, 400, AGENT_MESSAGES.nothing);
  });

  it.each([
    ['a blank payee', { payeeName: '   ' }],
    ['an empty payee', { payeeName: '' }],
    ['a cleared category', { categoryId: null }],
    ['a cleared memo', { memo: null }],
    ['an empty memo', { memo: '' }],
    ['a whitespace-only memo', { memo: '   ' }],
  ])('that would clear a field: %s (400)', async (_label, fields) => {
    await expectRefused({ ...fields, agentProposal: AGENT }, 400, AGENT_MESSAGES.clears);
  });

  it('on the payee or category of a transfer row (409); its memo is allowed', async () => {
    const transfer = {
      newTransactions: [
        candidateRow({
          rowId: 'new-1',
          transferPayeeId: 'tp-1',
          transferAccountId: 'acct-2',
          transferAccountName: 'Savings',
        }),
      ],
    };
    await expectRefused(
      { payeeName: 'X', agentProposal: AGENT },
      409,
      AGENT_MESSAGES.transfer,
      'new-1',
      transfer
    );
    await expectRefused(
      { categoryId: 'groceries', agentProposal: AGENT },
      409,
      AGENT_MESSAGES.transfer,
      'new-1',
      transfer
    );
    const memo = await callPatch({ memo: 'to savings', agentProposal: AGENT });
    expect(memo.status).toBe(200);
  });

  it('a single category on a split row or a locked existing split (409)', async () => {
    await expectRefused(
      { categoryId: 'groceries', agentProposal: AGENT },
      409,
      AGENT_MESSAGES.noSingleCategory,
      'new-1',
      {
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            splitLines: [
              splitLine({ lineId: 'a', amount: -60000, categoryId: 'groceries' }),
              splitLine({ lineId: 'b', amount: -40000, categoryId: 'groceries' }),
            ],
          }),
        ],
      }
    );
    await expectRefused(
      { categoryId: 'groceries', agentProposal: AGENT },
      409,
      AGENT_MESSAGES.noSingleCategory,
      'upd-1',
      { pendingUpdates: [pendingRow({ rowId: 'upd-1', categoryLocked: true })] }
    );
  });

  it.each([
    ['an id the snapshot does not hold', 'not-in-snapshot', policyCategories()],
    ['an unassignable internal (Uncategorized)', 'uncat', policyCategories()],
    ['any id, when the snapshot is empty (no "unknown snapshot" pass)', 'groceries', []],
  ])('a category that is %s (400)', async (_label, categoryId, categories) => {
    await expectRefused({ categoryId, agentProposal: AGENT }, 400, 'Unknown category', 'new-1', {
      categories,
    });
  });

  it('income-only Ready to Assign on an expense (400, the same text review shows)', async () => {
    await expectRefused(
      { categoryId: RTA_ID, agentProposal: AGENT },
      400,
      '"Internal Master Category / Inflow: Ready to Assign" is income-only — a negative transaction cannot use it. Pick another category.'
    );
  });

  it('a marker with high confidence (400, from the body parser)', async () => {
    await seed(openSession());
    const before = await bytes();
    const res = await callPatch({ memo: 'm', agentProposal: { reason: 'r', confidence: 'high' } });
    expect(res.status).toBe(400);
    expect(await bytes()).toBe(before);
  });
});

describe('the human path never stores a high-confidence agent suggestion', () => {
  it('drops it to no suggestion, while the category itself still lands', async () => {
    await seed(openSession());

    const res = await callPatch({
      categoryId: 'groceries',
      categoryName: GROCERIES,
      categorySuggestion: {
        categoryId: 'groceries',
        categoryName: GROCERIES,
        source: 'agent',
        confidence: 'high',
        reason: 'r',
      },
    });

    expect(res.status).toBe(200);
    const row = await newRow();
    expect(row.categoryId).toBe('groceries');
    expect(row.categorySuggestion).toBeNull();
  });
});

describe('agent proposal — a payee change makes a suggestion for the earlier payee no longer trusted', () => {
  it("drops it to the agent's confidence and says it was for the earlier payee", async () => {
    await seed(
      openSession({
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            payeeName: 'Example Market',
            categoryId: 'groceries',
            categoryName: GROCERIES,
            categorySuggestion: {
              categoryId: 'groceries',
              categoryName: GROCERIES,
              source: 'payee_history',
              confidence: 'high',
              reason: 'Used 9 times for this payee',
            },
          }),
        ],
      })
    );

    const res = await callPatch({
      payeeName: 'Corner Shop',
      agentProposal: { reason: 'r', confidence: 'medium' },
    });

    expect(res.status).toBe(200);
    const suggestion = (await newRow()).categorySuggestion;
    expect(suggestion).toMatchObject({
      categoryId: 'groceries',
      source: 'payee_history',
      confidence: 'medium',
    });
    expect(suggestion?.reason).toContain('Example Market');
    expect(suggestion?.reason).toContain('Used 9 times for this payee');
  });

  it('leaves a lower confidence as it is, and a memo-only proposal leaves the suggestion alone', async () => {
    const low = {
      categoryId: 'groceries',
      categoryName: GROCERIES,
      source: 'payee_history' as const,
      confidence: 'low' as const,
      reason: 'Used once',
    };
    await seed(
      openSession({
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            categoryId: 'groceries',
            categoryName: GROCERIES,
            categorySuggestion: low,
          }),
          candidateRow({
            rowId: 'new-2',
            categoryId: 'groceries',
            categoryName: GROCERIES,
            categorySuggestion: { ...low, confidence: 'high' },
          }),
        ],
      })
    );

    await callPatch({ payeeName: 'Renamed', agentProposal: { reason: 'r', confidence: 'medium' } });
    await callPatch({ memo: 'note', agentProposal: AGENT }, 'new-2');

    expect((await newRow()).categorySuggestion?.confidence).toBe('low');
    expect((await newRow('new-2')).categorySuggestion).toEqual({ ...low, confidence: 'high' });
  });
});

describe('agent proposal — text an agent may not write', () => {
  it.each([
    ['NUL', '\u0000'],
    ['BEL', '\u0007'],
    ['a newline', '\n'],
    ['a tab', '\t'],
    ['DEL', '\u007f'],
    ['a C1 control', '\u0085'],
    ['LINE SEPARATOR', ' '],
    ['PARAGRAPH SEPARATOR', ' '],
    ['LEFT-TO-RIGHT EMBEDDING', '‪'],
    ['RIGHT-TO-LEFT OVERRIDE', '‮'],
    ['LEFT-TO-RIGHT ISOLATE', '⁦'],
    ['POP DIRECTIONAL ISOLATE', '⁩'],
  ])('refuses %s in the payee, the memo and the reason (400, file untouched)', async (_l, ch) => {
    for (const body of [
      { payeeName: `Shop${ch}Name`, agentProposal: AGENT },
      { memo: `memo ${ch} text`, agentProposal: AGENT },
      { memo: 'memo', agentProposal: { ...AGENT, reason: `why ${ch} this` } },
    ]) {
      await seed(openSession());
      const before = await bytes();
      const res = await callPatch(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(AGENT_MESSAGES.unsafeText);
      expect(await bytes()).toBe(before);
    }
  });

  it('accepts plain Hebrew with the ordinary direction marks U+200E and U+200F', async () => {
    await seed(openSession());
    const payeeName = 'סופר דוגמה‏';
    const memo = '‎כרטיס 7101';
    const reason = 'רשת סופרמרקטים‏';

    const res = await callPatch({ payeeName, memo, agentProposal: { reason, confidence: 'low' } });

    expect(res.status).toBe(200);
    expect(await newRow()).toMatchObject({
      payeeName,
      memo,
      agentPayee: { value: payeeName, reason },
    });
  });
});

describe('approving a row an agent changed needs the revision the person saw (a stale tab)', () => {
  it('counts every proposal that changes something, and only those', async () => {
    await seed(openSession());

    await callPatch({ payeeName: 'Example Market', agentProposal: AGENT });
    expect((await newRow()).agentRevision).toBe(1);
    await callPatch({ payeeName: 'Example Market', agentProposal: AGENT });
    expect((await newRow()).agentRevision).toBe(1);
    await callPatch({ memo: 'weekly', agentProposal: AGENT });
    expect((await newRow()).agentRevision).toBe(2);
  });

  it('refuses an approval that does not carry the current revision (409, fixed text, file untouched)', async () => {
    await seed(openSession());
    await callPatch({ categoryId: 'groceries', agentProposal: AGENT });

    for (const stale of [{}, { agentRevision: 0 }, { agentRevision: 2 }]) {
      const before = await bytes();
      const res = await callPatch({ reviewStatus: 'approved', ...stale });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe(STALE_ROW_MESSAGE);
      expect(await bytes()).toBe(before);
    }

    const fresh = await callPatch({ reviewStatus: 'approved', agentRevision: 1 });
    expect(fresh.status).toBe(200);
    expect((await newRow()).reviewStatus).toBe('approved');
  });

  it('edits that are not an approval still go through on a row an agent changed', async () => {
    await seed(openSession());
    await callPatch({ categoryId: 'groceries', agentProposal: AGENT });

    const res = await callPatch({ memo: 'a person edits it first' });

    expect(res.status).toBe(200);
    expect((await newRow()).memo).toBe('a person edits it first');
  });

  it('a row no agent touched approves as before, with or without a revision', async () => {
    await seed(
      openSession({
        newTransactions: [
          candidateRow({ rowId: 'new-1', categoryId: 'groceries', categoryName: GROCERIES }),
          candidateRow({ rowId: 'new-2', categoryId: 'groceries', categoryName: GROCERIES }),
        ],
      })
    );

    expect((await callPatch({ reviewStatus: 'approved' })).status).toBe(200);
    expect((await callPatch({ reviewStatus: 'approved', agentRevision: 0 }, 'new-2')).status).toBe(
      200
    );
  });

  it("an unconfirmed row's status change still works with the revision attached", async () => {
    await seed(
      openSession({
        status: 'partially_imported',
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus: 'pending',
            createOutcomeUnknown: true,
            categoryId: 'groceries',
            categoryName: GROCERIES,
            agentRevision: 3,
          }),
        ],
      })
    );

    const res = await callPatch({ reviewStatus: 'approved', agentRevision: 3 });

    expect(res.status).toBe(200);
    expect((await newRow()).reviewStatus).toBe('approved');
  });
});
