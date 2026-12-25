import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  session,
  candidateRow,
  pendingRow as sharedPendingRow,
  providerTx,
  policyCategories,
  RTA_ID,
  RTA_NAME,
  itemAt,
} from '@sync/test-support';
import { createSessionStoreFake } from '@/test-support/session-store-fake';
import { generateImportId } from '@sync/matcher';
import type {
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
  SplitLine,
  YnabCreateTransaction,
  YnabUpdateTransaction,
  ImportRouteResponse,
} from '@sync/types';
import type { KeptListener } from '@sync/store-file';

// Mock the I/O + YNAB boundaries; the REAL matcher builders run so the test exercises
// the route's regular-vs-transfer split end to end (just not the network/disk).
const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  createTransactions: vi.fn(),
  updateTransaction: vi.fn(),
  getTransactionById: vi.fn(),
  getTransactions: vi.fn(),
  saved: null as SyncSession | null,
  throwOnMutate: undefined as Error | undefined,
  throwOnWrite: undefined as Error | undefined,
  // Call-order log shared with the session-store fake — the fake pushes 'write' at the
  // moment it durably persists the session; captureAliases/captureDecisions below push their own
  // names when invoked, so a test can assert the durable write happened FIRST.
  calls: [] as string[],
  // Typed parameters so `mock.calls[0][0]` is addressable (a no-arg signature types calls as `[][]`).
  captureAliases: vi.fn(async (_aliases: unknown, _now?: number, _onKept?: KeptListener) => 0),
  captureDecisions: vi.fn(async (_drafts: unknown, _now?: number, _onKept?: KeptListener) => 0),
  captureIgnores: vi.fn(async (_drafts: unknown, _now?: number, _onKept?: KeptListener) => 0),
}));

// The project root a kept copy's path is named from (DECISIONS #134). Invented.
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => '/srv/israeli-bank-sync-for-ynab' }));
const PROJECT_ROOT = '/srv/israeli-bank-sync-for-ynab';

vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks));

vi.mock('@/lib/ynab', () => ({
  getYnabClient: () => ({
    createTransactions: mocks.createTransactions,
    updateTransaction: mocks.updateTransaction,
    getTransactionById: mocks.getTransactionById,
    getTransactions: mocks.getTransactions,
  }),
}));

vi.mock('@/lib/payee-aliases-store', () => ({
  captureAliases: mocks.captureAliases,
}));

vi.mock('@/lib/sync-decisions-store', () => ({
  captureDecisions: mocks.captureDecisions,
  captureIgnores: mocks.captureIgnores,
}));

import { POST } from './route';
import { scheduleSessionPrune } from '@/lib/session-store';

function callImport(id = 's1') {
  return POST(routeRequest(`/api/sessions/${id}/import`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });
}

// This describe's own default `reviewStatus: 'approved'` (NOT the shared 'pending') is
// load-bearing throughout the file — only approved rows are importable, and most tests below
// build a row via a bare/near-bare call expecting it to be picked up by the import route.
function makeSession(over: Partial<SyncSession> = {}): SyncSession {
  return session({
    id: 's1',
    createdAt: '2026-06-01T00:00:00.000Z',
    provider: 'hapoalim',
    ynabAccountId: 'acct-poalim',
    ynabAccountName: 'Checking - Poalim',
    fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
    ...over,
  });
}

function newRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: {
      date: '2026-05-10',
      amount: -100,
      description: 'X',
      identifier: 'id-1',
      type: 'normal',
    },
    payeeName: 'X',
    reviewStatus: 'approved',
    ...over,
  });
}

function pendingRow(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return sharedPendingRow({
    provider: {
      date: '2026-05-12',
      amount: -88,
      description: 'P',
      identifier: 'p1',
      type: 'normal',
    },
    ynabTransaction: {
      id: 'y1',
      date: '2026-05-12',
      amount: -88000,
      payee_name: null,
      memo: null,
      import_id: null,
    },
    payeeName: 'P',
    reviewStatus: 'approved',
    ...over,
  });
}

/** Make the account read-back return one live YNAB transaction per import id. */
function liveInYnab(...importIds: string[]) {
  mocks.getTransactions.mockImplementation(async () => {
    mocks.calls.push('read-back');
    return {
      transactions: importIds.map((import_id, i) => ({
        id: `live-${i}`,
        account_id: 'acct-poalim',
        import_id,
        deleted: false,
      })),
      server_knowledge: 0,
    };
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mocks.session = null;
  mocks.saved = null;
  mocks.throwOnMutate = undefined;
  mocks.throwOnWrite = undefined;
  mocks.calls = [];
  mocks.createTransactions
    .mockReset()
    .mockResolvedValue({ transaction_ids: ['a', 'b'], duplicate_import_ids: [] });
  mocks.updateTransaction.mockReset().mockResolvedValue({});
  mocks.getTransactionById
    .mockReset()
    .mockResolvedValue({ transaction: { subtransactions: [{ id: 'sub-1' }, { id: 'sub-2' }] } });
  // The account read-back that confirms an unconfirmed row: nothing live by default.
  mocks.getTransactions.mockReset().mockImplementation(async () => {
    mocks.calls.push('read-back');
    return { transactions: [], server_knowledge: 0 };
  });
  mocks.captureAliases.mockReset().mockImplementation(async (_aliases: unknown) => {
    mocks.calls.push('aliases');
    return 0;
  });
  mocks.captureDecisions.mockReset().mockImplementation(async (_drafts: unknown) => {
    mocks.calls.push('decisions');
    return 0;
  });
  mocks.captureIgnores.mockReset().mockImplementation(async (_drafts: unknown) => {
    mocks.calls.push('ignores');
    return 0;
  });
});

describe('POST /api/sessions/[id]/import — session not found', () => {
  it('404s when the session does not exist — the mutateSession fake must not silently proceed with a null session', async () => {
    mocks.session = null;

    const res = await callImport();

    expect(res.status).toBe(404);
    expect(mocks.saved).toBeNull();
  });
});

describe('POST /api/sessions/[id]/import — no raw error messages', () => {
  it('never echoes a raw error message in a 500', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });
    mocks.throwOnMutate = new Error('token=hunter22');

    const res = await callImport();
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Failed to import transactions' });
  });
});

describe('POST /api/sessions/[id]/import — transfer split', () => {
  it('creates a transfer (payee_id, no category) alongside a regular categorized row', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'reg-1',
          categoryId: 'cat-1',
          payeeName: 'Shop',
          provider: {
            date: '2026-05-10',
            amount: -50,
            description: 'Shop',
            identifier: 'r1',
            type: 'normal',
          },
        }),
        newRow({
          rowId: 'xfer-1',
          transferPayeeId: 'tp-oz',
          transferAccountName: 'One Zero',
          provider: {
            date: '2026-05-11',
            amount: -200,
            description: 'העברה',
            identifier: 'x1',
            type: 'normal',
          },
        }),
      ],
    });

    const res = await callImport();
    const body = (await res.json()) as { created: number };

    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(2);

    const transfer = txs.find((t) => t.payee_id);
    const regular = txs.find((t) => t.category_id);
    expect(transfer).toMatchObject({ payee_id: 'tp-oz', amount: -200000 });
    expect(transfer?.category_id).toBeUndefined();
    expect(transfer?.payee_name).toBeUndefined();
    expect(regular).toMatchObject({ category_id: 'cat-1', payee_name: 'Shop' });
    expect(regular?.payee_id).toBeUndefined();
    expect(body.created).toBe(2);

    // Both rows flip to imported.
    const rows = mocks.saved?.newTransactions ?? [];
    expect(rows.every((r) => r.reviewStatus === 'imported')).toBe(true);
  });

  it('updates a pending transfer with payee_id (no category) and a regular pending with category', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({ rowId: 'preg-1', categoryId: 'cat-9', payeeName: 'Pay' }),
        pendingRow({
          rowId: 'pxfer-1',
          transferPayeeId: 'tp-disc',
          ynabTransaction: {
            id: 'y2',
            date: '2026-05-13',
            amount: -300000,
            payee_name: 'העברה מהבנק',
            memo: null,
            import_id: null,
          },
        }),
      ],
    });

    await callImport();

    expect(mocks.updateTransaction).toHaveBeenCalledTimes(2);
    const payloads = mocks.updateTransaction.mock.calls.map(
      (c) => c[2]
    ) as Partial<YnabUpdateTransaction>[];
    const transferUpd = payloads.find((p) => p.payee_id);
    const regularUpd = payloads.find((p) => p.category_id);
    expect(transferUpd?.payee_id).toBe('tp-disc');
    expect(transferUpd?.category_id).toBeUndefined();
    expect(regularUpd).toMatchObject({ payee_name: 'Pay', category_id: 'cat-9' });
  });
});

describe('POST /api/sessions/[id]/import — payee-alias capture', () => {
  const beDesc = 'בי דראגסטורס אשדוד';
  const regNew = (over: Partial<SyncSessionCandidate> = {}) =>
    newRow({
      rowId: 'reg-1',
      categoryId: 'cat-1',
      payeeName: 'BE',
      provider: {
        date: '2026-05-10',
        amount: -50,
        description: beDesc,
        identifier: 'r1',
        type: 'normal',
      },
      ...over,
    });

  it('captures a genuine rename on an imported regular NEW row', async () => {
    mocks.session = makeSession({ newTransactions: [regNew()] });
    await callImport();
    expect(mocks.captureAliases).toHaveBeenCalledTimes(1);
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([
      { description: beDesc, payeeName: 'BE' },
    ]);
  });

  it('excludes transfer rows from capture', async () => {
    mocks.session = makeSession({
      newTransactions: [
        regNew(),
        newRow({
          rowId: 'xfer-1',
          transferPayeeId: 'tp-oz',
          payeeName: 'One Zero',
          provider: {
            date: '2026-05-11',
            amount: -200,
            description: 'העברה',
            identifier: 'x1',
            type: 'normal',
          },
        }),
      ],
    });
    await callImport();
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([
      { description: beDesc, payeeName: 'BE' },
    ]);
  });

  it('excludes rule-renamed rows (payeeSource === "rule") — a rule rewrote a GENERIC description', async () => {
    // The provider rule extracted the payee from the memo (לטובת:); the bank description is a
    // generic transfer label shared by MANY payees. Learning generic→specific would pre-label
    // other people's transfers next sync — so the pair must NOT be captured, on new OR pending.
    mocks.session = makeSession({
      newTransactions: [
        regNew(), // genuine rename — still captured
        newRow({
          rowId: 'rule-1',
          categoryId: 'cat-2',
          payeeName: 'עידו כרמי',
          payeeSource: 'rule',
          provider: {
            date: '2026-05-11',
            amount: -350,
            description: 'העברה בבנקאות בערוץ ישיר',
            identifier: 'r2',
            type: 'normal',
          },
        }),
      ],
      pendingUpdates: [
        pendingRow({
          rowId: 'rule-p1',
          categoryId: 'cat-3',
          payeeName: 'טל גבע',
          payeeSource: 'rule',
          provider: {
            date: '2026-05-12',
            amount: -88,
            description: 'העברה בבנקאות בערוץ ישיר',
            identifier: 'p2',
            type: 'normal',
          },
        }),
      ],
    });
    await callImport();
    expect(mocks.captureAliases).toHaveBeenCalledTimes(1);
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([
      { description: beDesc, payeeName: 'BE' }, // only the genuine rename
    ]);
  });

  it('excludes trivial renames (payee === bank description)', async () => {
    mocks.session = makeSession({
      newTransactions: [
        regNew({
          payeeName: 'Shop',
          provider: {
            date: '2026-05-10',
            amount: -50,
            description: 'Shop',
            identifier: 'r1',
            type: 'normal',
          },
        }),
      ],
    });
    await callImport();
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([]);
  });

  it('does NOT capture rows that failed to import', async () => {
    mocks.createTransactions.mockReset().mockRejectedValue(new Error('YNAB down'));
    mocks.session = makeSession({ newTransactions: [regNew()] });
    await callImport();
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([]);
  });

  it('captures a genuine rename on an imported regular PENDING row', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'preg-1',
          categoryId: 'cat-9',
          payeeName: 'BE',
          provider: {
            date: '2026-05-12',
            amount: -88,
            description: beDesc,
            identifier: 'p1',
            type: 'normal',
          },
        }),
      ],
    });
    await callImport();
    expect(mocks.captureAliases).toHaveBeenCalledTimes(1);
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([
      { description: beDesc, payeeName: 'BE' },
    ]);
  });

  it('is non-fatal: a capture failure does not fail the import', async () => {
    mocks.captureAliases.mockReset().mockRejectedValue(new Error('disk full'));
    mocks.session = makeSession({ newTransactions: [regNew()] });
    const res = await callImport();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { created: number };
    expect(body.created).toBe(2);
  });
});

describe('POST /api/sessions/[id]/import — sync decisions', () => {
  it('records an imported pending update as a reconciliation so it stops recurring', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ categoryId: 'cat-1' })],
    });

    await callImport();

    expect(mocks.captureDecisions).toHaveBeenCalledTimes(1);
    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-poalim',
        providerKey: 'p1|2026-05-12',
        ynabTransactionId: 'y1',
        bankAmount: -88000,
      },
    ]);
  });

  it('records NOTHING for rows skipped in the same session — they come back next sync', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'new-9', reviewStatus: 'skipped' })],
      pendingUpdates: [
        pendingRow({ rowId: 'upd-9', reviewStatus: 'skipped' }),
        pendingRow({ categoryId: 'cat-1' }),
      ],
    });

    await callImport();

    const drafts = itemAt(mocks.captureDecisions.mock.calls, 0)[0] as Array<
      Record<string, unknown>
    >;
    // Only the row that was actually imported (rowId `upd-1`, keyed `p1`).
    expect(drafts).toEqual([
      {
        ynabAccountId: 'acct-poalim',
        providerKey: 'p1|2026-05-12',
        ynabTransactionId: 'y1',
        bankAmount: -88000,
      },
    ]);
  });

  it('does not record rows that failed to update', async () => {
    mocks.updateTransaction.mockReset().mockRejectedValue(new Error('YNAB 500'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ categoryId: 'cat-1' })] });

    await callImport();

    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([]);
  });

  it('is non-fatal: a decision-capture failure does not fail the import', async () => {
    mocks.captureDecisions.mockReset().mockRejectedValue(new Error('disk full'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ categoryId: 'cat-1' })] });

    const res = await callImport();

    expect(res.status).toBe(200);
    expect(mocks.saved?.status).toBe('imported');
  });
});

describe('POST /api/sessions/[id]/import — unassignable categories (YNAB splits)', () => {
  const SPLIT_ID = 'aa000005-0000-4000-8000-000000000005';
  const categories = [
    {
      groupName: 'Everyday',
      groupId: 'g1',
      categories: [{ id: 'cat-real', name: 'Groceries', fullName: 'Everyday / Groceries' }],
    },
  ];

  it('omits a category id that is not in the session snapshot, preserving the YNAB split', async () => {
    // Mirrors the real VISA-7102 row: the payee's history said "Split", which is not an
    // assignable category — sending it would clobber the split's own sub-categories.
    mocks.session = makeSession({
      categories,
      pendingUpdates: [pendingRow({ categoryId: SPLIT_ID, categoryName: 'Split' })],
    });

    await callImport();

    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    const payload = itemAt(mocks.updateTransaction.mock.calls, 0)[2] as Record<string, unknown>;
    expect(payload.category_id).toBeUndefined();
    expect(payload.payee_name).toBe('P'); // the rest of the update still goes through
  });

  it('still sends a category that IS in the snapshot', async () => {
    mocks.session = makeSession({
      categories,
      pendingUpdates: [pendingRow({ categoryId: 'cat-real', categoryName: 'Groceries' })],
    });

    await callImport();

    const payload = itemAt(mocks.updateTransaction.mock.calls, 0)[2] as Record<string, unknown>;
    expect(payload.category_id).toBe('cat-real');
  });
});

describe('POST /api/sessions/[id]/import — pending-row memo', () => {
  const withYnabMemo = (over: Partial<SyncSessionPendingUpdate>) =>
    pendingRow({
      categoryId: 'cat-1',
      ynabTransaction: { ...pendingRow().ynabTransaction, memo: 'my note' },
      ...over,
    });

  it('clears the YNAB memo when the user emptied a YNAB-seeded memo', async () => {
    mocks.session = makeSession({
      pendingUpdates: [withYnabMemo({ memo: null, bankMemo: 'bank text' })],
    });
    await callImport();
    expect(mocks.updateTransaction.mock.calls[0]?.[2]).toHaveProperty('memo', null);
  });

  it('sends an edited memo', async () => {
    mocks.session = makeSession({
      pendingUpdates: [withYnabMemo({ memo: 'edited', bankMemo: 'bank text' })],
    });
    await callImport();
    expect(mocks.updateTransaction.mock.calls[0]?.[2]).toHaveProperty('memo', 'edited');
  });
});

describe('POST /api/sessions/[id]/import — empty category snapshot', () => {
  it('leaves category ids alone when the session has no snapshot to check against', async () => {
    // Without a snapshot we cannot tell assignable from not — stripping every category
    // would silently import everything uncategorized, which is worse than sending it.
    mocks.session = makeSession({
      categories: [],
      pendingUpdates: [pendingRow({ categoryId: 'cat-unknown' })],
    });

    await callImport();

    const payload = itemAt(mocks.updateTransaction.mock.calls, 0)[2] as Record<string, unknown>;
    expect(payload.category_id).toBe('cat-unknown');
  });
});

describe('POST /api/sessions/[id]/import — income-only category on an expense is rejected', () => {
  const RTA = 'Inflow: Ready to Assign';
  const categories = [
    {
      groupId: 'internal',
      groupName: 'Internal Master Category',
      categories: [{ id: 'cat-rta', name: RTA, fullName: `Internal Master Category / ${RTA}` }],
    },
    {
      groupId: 'g1',
      groupName: 'Variable Expenses',
      categories: [
        { id: 'cat-real', name: 'Groceries', fullName: 'Variable Expenses / Groceries' },
      ],
    },
  ];

  it('reports the row as an error and never sends it to YNAB', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [newRow({ rowId: 'new-bad', categoryId: 'cat-rta', categoryName: RTA })],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.created).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'new-bad', error: expect.stringContaining('income-only') },
    ]);
  });

  it('leaves the rejected row approved (not imported) so it can be fixed and retried', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [newRow({ rowId: 'new-bad', categoryId: 'cat-rta', categoryName: RTA })],
    });

    await callImport();

    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('still imports the other approved rows in the same session', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({ rowId: 'new-bad', categoryId: 'cat-rta', categoryName: RTA }),
        newRow({
          rowId: 'new-ok',
          categoryId: 'cat-real',
          categoryName: 'Groceries',
          provider: {
            date: '2026-05-11',
            amount: -60,
            description: 'Shufersal',
            identifier: 'id-2',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    const sent = itemAt(mocks.createTransactions.mock.calls, 0)[1] as YnabCreateTransaction[];
    expect(sent).toHaveLength(1);
    expect(sent[0]?.category_id).toBe('cat-real');
    expect(body.errors).toHaveLength(1);
  });

  it('gives a row that breaks two rules only the lookalike error, and reports one check at a time', async () => {
    // The lookalike error is the more serious (it fabricates a payee and poisons the alias
    // store), so it wins for a row that also carries an income-only category; the generic
    // "not ready" comes last, for what neither specific check claimed.
    const label = 'Transfer : Checking - One Zero';
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({ rowId: 'new-1', categoryId: 'cat-rta', categoryName: RTA }),
        newRow({ rowId: 'new-2', payeeName: label, categoryId: 'cat-rta', categoryName: RTA }),
        newRow({ rowId: 'new-3', categoryId: null }),
        newRow({ rowId: 'new-4', payeeName: label, categoryId: 'cat-real' }),
      ],
    });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.errors.map((e) => e.rowId)).toEqual(['new-2', 'new-4', 'new-1', 'new-3']);
    expect(body.errors[0]?.error).toContain(label);
    expect(body.errors[1]?.error).toContain(label);
    expect(body.errors[2]?.error).toContain('income-only');
    expect(body.errors[3]?.error).toContain('not ready');
  });

  it('allows the same category on an INFLOW row', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({
          rowId: 'new-inflow',
          categoryId: 'cat-rta',
          categoryName: RTA,
          provider: {
            date: '2026-05-10',
            amount: 3000,
            description: 'BIT',
            identifier: 'in-1',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(body.errors).toEqual([]);
    const sent = itemAt(mocks.createTransactions.mock.calls, 0)[1] as YnabCreateTransaction[];
    expect(sent[0]?.category_id).toBe('cat-rta');
  });

  it('rejects a pending update the same way', async () => {
    mocks.session = makeSession({
      categories,
      pendingUpdates: [pendingRow({ rowId: 'upd-bad', categoryId: 'cat-rta', categoryName: RTA })],
    });

    const body = await (await callImport()).json();

    expect(mocks.updateTransaction).not.toHaveBeenCalled();
    expect(body.updated).toBe(0);
    expect(body.errors[0].rowId).toBe('upd-bad');
  });

  it('catches a row whose stored name is stale, resolving the id against the snapshot', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [newRow({ rowId: 'new-stale', categoryId: 'cat-rta', categoryName: null })],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.errors[0].rowId).toBe('new-stale');
  });
});

describe('POST /api/sessions/[id]/import — income-only category inside a SPLIT is rejected', () => {
  // A "complete" (balanced, fully categorized) split whose sums to the row's total but includes
  // one line on the income-only "Inflow: Ready to Assign" category — disallowed by the parent's
  // own (outflow) sign, per `disallowedSplitLineName`'s "line sign OR parent sign" rule.
  const BAD_SPLIT: SplitLine[] = [
    { lineId: 'sl-1', amount: 10000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
    {
      lineId: 'sl-2',
      amount: -110000,
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
      memo: null,
    },
  ]; // sums to -100000, matching newRow()'s default provider amount (-100)

  it('rejects an approved NEW row whose complete split contains an income-only line', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [
        newRow({ rowId: 'new-split-bad', categoryId: null, splitLines: BAD_SPLIT }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.created).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'new-split-bad', error: expect.stringContaining('income-only') },
    ]);
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('rejects an approved PENDING row whose complete split contains an income-only line, without ever calling updateTransaction', async () => {
    // Sums to -88000, matching pendPendingRow()'s default ynabTransaction.amount.
    const badPendingSplit: SplitLine[] = [
      { lineId: 'sl-1', amount: 10000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
      {
        lineId: 'sl-2',
        amount: -98000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];
    mocks.session = makeSession({
      categories: policyCategories(),
      pendingUpdates: [
        pendingRow({ rowId: 'upd-split-bad', categoryId: null, splitLines: badPendingSplit }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.updateTransaction).not.toHaveBeenCalled();
    expect(body.updated).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'upd-split-bad', error: expect.stringContaining('income-only') },
    ]);
    expect(mocks.saved!.pendingUpdates[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('does NOT reject a categoryLocked pending row carrying STALE disallowed split lines — categoryLocked rows never send category_id/splitLines to YNAB', async () => {
    // A legacy file / direct API write could leave a categoryLocked row's splitLines set to
    // something disallowed, but `toYnabUpdateTransactions` checks `categoryLocked` FIRST and
    // never reads `splitLines` for such a row — so nothing disallowed would ever reach YNAB, and
    // rejecting it here would be a false positive.
    const staleSplit: SplitLine[] = [
      { lineId: 'sl-1', amount: 10000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
      {
        lineId: 'sl-2',
        amount: -98000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];
    mocks.session = makeSession({
      categories: policyCategories(),
      pendingUpdates: [
        pendingRow({
          rowId: 'upd-locked',
          categoryId: null,
          categoryLocked: true,
          splitLines: staleSplit,
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(body.errors).toEqual([]);
    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.saved!.pendingUpdates[0]?.reviewStatus).toBe('imported');
  });

  it('does NOT reject an approved pending TRANSFER row carrying STALE disallowed split lines — transfers never send category_id/splitLines either', async () => {
    const staleSplit: SplitLine[] = [
      { lineId: 'sl-1', amount: 10000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
      {
        lineId: 'sl-2',
        amount: -98000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];
    mocks.session = makeSession({
      categories: policyCategories(),
      pendingUpdates: [
        pendingRow({
          rowId: 'upd-xfer',
          transferPayeeId: 'tp-oz',
          categoryId: null,
          splitLines: staleSplit,
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(body.errors).toEqual([]);
    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    const payload = itemAt(mocks.updateTransaction.mock.calls, 0)[2] as Record<string, unknown>;
    expect(payload.payee_id).toBe('tp-oz');
    expect(mocks.saved!.pendingUpdates[0]?.reviewStatus).toBe('imported');
  });
});

describe('POST /api/sessions/[id]/import — transfer-payee-label lookalikes rejected', () => {
  const TRANSFER_LABEL = 'Transfer : Checking - One Zero';
  const categories = [
    {
      groupId: 'g1',
      groupName: 'Everyday',
      categories: [{ id: 'cat-real', name: 'Groceries', fullName: 'Everyday / Groceries' }],
    },
  ];

  it('reports the row as an error and never sends it to YNAB', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({
          rowId: 'lookalike-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: null,
          categoryId: 'cat-real',
          categoryName: 'Groceries',
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.created).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'lookalike-1', error: expect.stringContaining(TRANSFER_LABEL) },
    ]);
  });

  it('leaves the rejected row approved so it can be fixed and retried', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({
          rowId: 'lookalike-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: null,
          categoryId: 'cat-real',
          categoryName: 'Groceries',
        }),
      ],
    });

    await callImport();

    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('imports a GENUINE transfer with the same payee name untouched', async () => {
    // ⚠️ Positive control: delete `!isTransferRow(t)` from the predicate and this test goes
    // RED — a real transfer legitimately carries this exact label and must still import via
    // payee_id (see "Transfers" in docs/reference/sync-logic.md).
    mocks.createTransactions
      .mockReset()
      .mockResolvedValue({ transaction_ids: ['xfer-1'], duplicate_import_ids: [] });
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'genuine-xfer-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: 'tp-oz',
          provider: {
            date: '2026-05-11',
            amount: -200,
            description: 'העברה',
            identifier: 'x1',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(body.errors).toEqual([]);
    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ payee_id: 'tp-oz', amount: -200000 });
    expect(itemAt(txs, 0).payee_name).toBeUndefined();
    expect(body.created).toBe(1);
  });

  it("counts a created transfer ONCE — YNAB's response also carries its mirror side", async () => {
    // Regression: one approved transfer row read "2 created". YNAB saves the counterpart in
    // the target account and returns it too; only this session's account is what we created.
    mocks.createTransactions.mockReset().mockResolvedValue({
      transaction_ids: ['xfer-1', 'xfer-1-mirror'],
      transactions: [
        { id: 'xfer-1', account_id: 'acct-poalim' },
        { id: 'xfer-1-mirror', account_id: 'acct-oz' },
      ],
      duplicate_import_ids: [],
    });
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'genuine-xfer-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: 'tp-oz',
          provider: {
            date: '2026-05-11',
            amount: -200,
            description: 'העברה',
            identifier: 'x1',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(body.errors).toEqual([]);
    expect(body.created).toBe(1);
  });

  it('rejects a PENDING row with a lookalike payee too', async () => {
    mocks.session = makeSession({
      categories,
      pendingUpdates: [
        pendingRow({
          rowId: 'plookalike-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: null,
          categoryId: 'cat-real',
          categoryName: 'Groceries',
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.updateTransaction).not.toHaveBeenCalled();
    expect(body.updated).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'plookalike-1', error: expect.stringContaining(TRANSFER_LABEL) },
    ]);
  });

  it('never learns a poisoned alias from a rejected row', async () => {
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({
          rowId: 'lookalike-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: null,
          categoryId: 'cat-real',
          categoryName: 'Groceries',
          provider: {
            date: '2026-05-10',
            amount: -50,
            description: 'משהו אחר',
            identifier: 'r1',
            type: 'normal',
          },
        }),
      ],
    });

    await callImport();

    expect(mocks.captureAliases).toHaveBeenCalledTimes(1);
    expect(mocks.captureAliases.mock.calls[0]?.[0]).toEqual([]);
  });

  it('still imports the other approved rows in the same session', async () => {
    mocks.createTransactions
      .mockReset()
      .mockResolvedValue({ transaction_ids: ['good-1'], duplicate_import_ids: [] });
    mocks.session = makeSession({
      categories,
      newTransactions: [
        newRow({
          rowId: 'lookalike-1',
          payeeName: TRANSFER_LABEL,
          transferPayeeId: null,
          categoryId: 'cat-real',
          categoryName: 'Groceries',
        }),
        newRow({
          rowId: 'good-1',
          categoryId: 'cat-real',
          categoryName: 'Groceries',
          payeeName: 'Shufersal',
          provider: {
            date: '2026-05-11',
            amount: -60,
            description: 'Shufersal',
            identifier: 'g1',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(1);
    expect(txs[0]?.payee_name).toBe('Shufersal');
    expect(body.errors).toHaveLength(1);
    expect(body.created).toBe(1);
  });
});

describe('POST /api/sessions/[id]/import — splits', () => {
  const SPLIT: SplitLine[] = [
    { lineId: 'sl-1', amount: -60000, categoryId: 'cat-1', categoryName: 'A', memo: null },
    { lineId: 'sl-2', amount: -40000, categoryId: 'cat-2', categoryName: 'B', memo: null },
  ];

  it('sends subtransactions[] in milliunits summing exactly to the parent, and category_id: null', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'split-1',
          categoryId: null,
          splitLines: SPLIT,
          payeeName: 'Shop',
          provider: {
            date: '2026-07-10',
            amount: -100,
            description: 'Shop',
            identifier: 'sp1',
            type: 'normal',
          },
        }),
      ],
    });

    await callImport();

    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(1);
    expect(txs[0]?.category_id).toBeNull();
    expect(txs[0]?.subtransactions).toEqual([
      { amount: -60000, category_id: 'cat-1' },
      { amount: -40000, category_id: 'cat-2' },
    ]);
    const sum = itemAt(txs, 0).subtransactions!.reduce((acc, s) => acc + s.amount, 0);
    expect(sum).toBe(itemAt(txs, 0).amount);
  });

  it('never sends category_id for a categoryLocked pending row — and does not 500 the whole import', async () => {
    // Before the fix, a categoryLocked pending row had NO categoryLocked flag threaded through
    // to toYnabUpdateTransactions, which then threw "missing category_id" OUTSIDE any try/catch
    // — 500ing the entire route, not just this row (the "review that can't be finished" bug).
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'locked-1',
          categoryId: null,
          categoryLocked: true,
          payeeName: 'Split payee',
        }),
      ],
    });

    const res = await callImport();

    expect(res.status).toBe(200);
    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    const payload = itemAt(mocks.updateTransaction.mock.calls, 0)[2] as Record<string, unknown>;
    expect(payload.category_id).toBeUndefined();
    expect(payload.subtransactions).toBeUndefined();
    expect(payload.payee_name).toBe('Split payee');
    expect(mocks.saved?.pendingUpdates[0]!.reviewStatus).toBe('imported');
    // No subtransactions in the body → no read-back verification needed.
    expect(mocks.getTransactionById).not.toHaveBeenCalled();
  });

  it('an unbalanced split row produces a per-row error and does NOT sink the other rows in the batch', async () => {
    const UNBALANCED: SplitLine[] = [
      { lineId: 'sl-1', amount: -30000, categoryId: 'cat-1', categoryName: 'A', memo: null },
    ]; // sums to -30000, but the row's total is -100000
    mocks.createTransactions
      .mockReset()
      .mockResolvedValue({ transaction_ids: ['good-1'], duplicate_import_ids: [] });

    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'good-1',
          categoryId: 'cat-9',
          payeeName: 'Good Shop',
          provider: {
            date: '2026-07-10',
            amount: -50,
            description: 'Good Shop',
            identifier: 'g1',
            type: 'normal',
          },
        }),
        newRow({
          rowId: 'bad-split-1',
          categoryId: null,
          splitLines: UNBALANCED,
          payeeName: 'Bad Shop',
          provider: {
            date: '2026-07-11',
            amount: -100,
            description: 'Bad Shop',
            identifier: 'b1',
            type: 'normal',
          },
        }),
      ],
    });

    const res = await callImport();
    const body = (await res.json()) as {
      created: number;
      errors: Array<{ rowId: string; error: string }>;
    };

    expect(res.status).toBe(200);
    // Only the good row reached createTransactions.
    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(1);
    expect(txs[0]?.payee_name).toBe('Good Shop');

    // The bad row is reported as its own per-row error, not a batch-wide failure.
    expect(body.errors).toEqual([expect.objectContaining({ rowId: 'bad-split-1' })]);
    expect(body.created).toBe(1);

    // The good row still gets marked imported; the bad one does not.
    const rows = mocks.saved?.newTransactions ?? [];
    expect(rows.find((r) => r.rowId === 'good-1')!.reviewStatus).toBe('imported');
    expect(rows.find((r) => r.rowId === 'bad-split-1')!.reviewStatus).not.toBe('imported');
  });
});

describe('POST /api/sessions/[id]/import — pending split-conversion read-back proof', () => {
  // Sums to -88000, matching pendingRow()'s default ynabTransaction.amount.
  const SPLIT: SplitLine[] = [
    { lineId: 'sl-1', amount: -50000, categoryId: 'cat-1', categoryName: 'A', memo: null },
    { lineId: 'sl-2', amount: -38000, categoryId: 'cat-2', categoryName: 'B', memo: null },
  ];

  it('counts a split conversion as updated and marks the row imported when the re-read confirms subtransactions landed', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'split-1',
          categoryId: null,
          splitLines: SPLIT,
          ynabTransaction: {
            id: 'y-split-1',
            date: '2026-05-12',
            amount: -88000,
            payee_name: null,
            memo: null,
            import_id: null,
          },
        }),
      ],
    });
    mocks.getTransactionById.mockResolvedValue({
      transaction: { subtransactions: [{ id: 'sub-1' }, { id: 'sub-2' }] },
    });

    const res = await callImport();
    const body = (await res.json()) as { updated: number; errors: unknown[] };

    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.getTransactionById).toHaveBeenCalledTimes(1);
    expect(mocks.getTransactionById).toHaveBeenCalledWith('last-used', 'y-split-1');
    expect(body.updated).toBe(1);
    expect(body.errors).toEqual([]);
    expect(mocks.saved?.pendingUpdates[0]!.reviewStatus).toBe('imported');
  });

  it('writes to the configured YNAB_BUDGET_ID (create and update), not a hardcoded last-used', async () => {
    vi.stubEnv('YNAB_BUDGET_ID', 'budget-xyz');
    mocks.session = makeSession({
      newTransactions: [newRow({ categoryId: 'cat-1' })],
      pendingUpdates: [pendingRow({ categoryId: 'cat-1' })],
    });

    await callImport();

    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    expect(mocks.createTransactions.mock.calls[0]?.[0]).toBe('budget-xyz');
    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.updateTransaction.mock.calls[0]?.[0]).toBe('budget-xyz');
  });

  it('reports a per-row error naming the scheduled-occurrence possibility when the re-read shows NO subtransactions, and does not sink the other row in the batch', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'split-1',
          categoryId: null,
          splitLines: SPLIT,
          ynabTransaction: {
            id: 'y-split-1_2026-07-18', // scheduled-occurrence composite id
            date: '2026-05-12',
            amount: -88000,
            payee_name: null,
            memo: null,
            import_id: null,
          },
        }),
        pendingRow({
          rowId: 'plain-1',
          categoryId: 'cat-9',
          payeeName: 'Plain',
          ynabTransaction: {
            id: 'y-plain-1',
            date: '2026-05-12',
            amount: -88000,
            payee_name: null,
            memo: null,
            import_id: null,
          },
        }),
      ],
    });
    // The split row's PUT reports success, but a re-read shows the split never actually
    // landed — the exact silent-no-op failure mode this whole ticket exists to catch.
    mocks.getTransactionById.mockResolvedValue({ transaction: { subtransactions: [] } });

    const res = await callImport();
    const body = (await res.json()) as {
      updated: number;
      errors: Array<{ rowId: string; error: string }>;
    };

    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]?.rowId).toBe('split-1');
    expect(body.errors[0]?.error).toMatch(/scheduled occurrence/i);

    // Only the unaffected plain row counts as updated/imported.
    expect(body.updated).toBe(1);
    const rows = mocks.saved?.pendingUpdates ?? [];
    expect(rows.find((r) => r.rowId === 'split-1')!.reviewStatus).not.toBe('imported');
    expect(rows.find((r) => r.rowId === 'plain-1')!.reviewStatus).toBe('imported');
  });

  it('records a per-row error rather than a silent success when the re-read itself throws', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'split-1',
          categoryId: null,
          splitLines: SPLIT,
          ynabTransaction: {
            id: 'y-split-1',
            date: '2026-05-12',
            amount: -88000,
            payee_name: null,
            memo: null,
            import_id: null,
          },
        }),
      ],
    });
    mocks.getTransactionById.mockRejectedValue(new Error('network blip'));

    const res = await callImport();
    const body = (await res.json()) as {
      updated: number;
      errors: Array<{ rowId: string; error: string }>;
    };

    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]?.rowId).toBe('split-1');
    expect(body.updated).toBe(0);
    expect(mocks.saved?.pendingUpdates[0]!.reviewStatus).not.toBe('imported');
  });

  it('does not perform an extra GET for a plain (non-split) pending update', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ categoryId: 'cat-1' })],
    });

    await callImport();

    expect(mocks.updateTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.getTransactionById).not.toHaveBeenCalled();
  });
});

describe('POST /api/sessions/[id]/import — approved-but-unapprovable rows are reported, not dropped', () => {
  // In the ordinary UI flow `withApprovalDemotion` (matcher.ts) demotes such a row back to
  // `pending` the moment a patch makes it un-importable — see the approval-demotion tests in
  // `web/src/lib/session-store.lock.test.ts`/`web/src/stores/session-store.approval-demotion.test.ts`.
  // This describe covers the route's OWN belt-and-suspenders for whatever reaches it anyway: a
  // session file written before that fix existed, or a direct API write that bypasses
  // `updateTransaction` — i.e. the exact `mocks.session` shape a test file can hand the route
  // directly without going through either chokepoint.
  it('reports an approved PENDING row with no category/transfer/split as "not ready" and never calls updateTransaction', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ rowId: 'upd-bare', categoryId: null })],
    });

    const body = await (await callImport()).json();

    expect(mocks.updateTransaction).not.toHaveBeenCalled();
    expect(body.updated).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'upd-bare', error: expect.stringMatching(/not ready/i) },
    ]);
    expect(mocks.saved!.pendingUpdates[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('reports an approved NEW row with no category/transfer/split with the SAME friendly message, never calling createTransactions', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'new-bare', categoryId: null })],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).not.toHaveBeenCalled();
    expect(body.created).toBe(0);
    expect(body.errors).toEqual([
      { rowId: 'new-bare', error: expect.stringMatching(/not ready/i) },
    ]);
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(mocks.saved!.status).toBe('partially_imported');
  });

  it('still imports the other approved rows in the same session alongside a not-ready one', async () => {
    mocks.createTransactions
      .mockReset()
      .mockResolvedValue({ transaction_ids: ['good-1'], duplicate_import_ids: [] });
    mocks.session = makeSession({
      newTransactions: [
        newRow({ rowId: 'new-bare', categoryId: null }),
        newRow({
          rowId: 'good-1',
          categoryId: 'cat-real',
          categoryName: 'Groceries',
          payeeName: 'Shufersal',
          provider: {
            date: '2026-05-11',
            amount: -60,
            description: 'Shufersal',
            identifier: 'g1',
            type: 'normal',
          },
        }),
      ],
    });

    const body = await (await callImport()).json();

    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    const txs = (mocks.createTransactions.mock.calls[0]?.[1] ?? []) as YnabCreateTransaction[];
    expect(txs).toHaveLength(1);
    expect(txs[0]?.payee_name).toBe('Shufersal');
    expect(body.created).toBe(1);
    expect(body.errors).toEqual([
      { rowId: 'new-bare', error: expect.stringMatching(/not ready/i) },
    ]);
  });
});

describe('POST /api/sessions/[id]/import — duplicate import ids', () => {
  it('marks a row YNAB reported as a duplicate import_id skipped (never imported) and returns its rowId', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'new-1',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'id-1' },
        }),
        newRow({
          rowId: 'new-2',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'id-2' },
        }),
      ],
    });
    const dupId = generateImportId({ ...newRow().provider, identifier: 'id-2' }, 'hapoalim')!;
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: ['a'],
      duplicate_import_ids: [dupId],
    });

    const res = await callImport();
    const body = (await res.json()) as ImportRouteResponse;

    expect(body).toMatchObject({
      created: 1,
      duplicateImportIds: [dupId],
      duplicateRowIds: ['new-2'],
      errors: [],
    });
    expect(mocks.saved!.newTransactions.map((t) => t.reviewStatus)).toEqual([
      'imported',
      'skipped',
    ]);
    expect(mocks.saved!.status).toBe('imported');
  });

  it('marks a TRANSFER new row skipped too, when YNAB reports its import_id as a duplicate', async () => {
    // One literal, used to BUILD the row and to derive the id YNAB reports — a second copy could
    // drift and leave the test pinning an id no row ever built, still green.
    const xferProvider = providerTx({
      date: '2026-05-11',
      amount: -200,
      description: 'העברה',
      identifier: 'x1',
    });
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'reg-1',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'id-1' },
        }),
        newRow({
          rowId: 'xfer-1',
          transferPayeeId: 'tp-oz',
          transferAccountName: 'One Zero',
          provider: xferProvider,
        }),
      ],
    });
    const dupId = generateImportId(xferProvider, 'hapoalim')!;
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: ['a'],
      duplicate_import_ids: [dupId],
    });

    const res = await callImport();
    const body = (await res.json()) as ImportRouteResponse;

    expect(body).toMatchObject({
      created: 1,
      duplicateImportIds: [dupId],
      duplicateRowIds: ['xfer-1'],
      errors: [],
    });
    const rows = mocks.saved!.newTransactions;
    expect(rows.find((t) => t.rowId === 'reg-1')?.reviewStatus).toBe('imported');
    expect(rows.find((t) => t.rowId === 'xfer-1')?.reviewStatus).toBe('skipped');
    expect(mocks.saved!.status).toBe('imported');
  });

  it('marks EVERY row sharing a reported duplicate import_id skipped (e.g. installment rows sharing an identifier), not just the last one built', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'inst-1',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'shared-id' },
        }),
        newRow({
          rowId: 'inst-2',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'shared-id' },
        }),
      ],
    });
    // Both rows share identifier, date AND amount, so they build one id — the case the route's
    // one-id-to-many-rows mapping exists for.
    const dupId = generateImportId({ ...newRow().provider, identifier: 'shared-id' }, 'hapoalim')!;
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: ['a'],
      duplicate_import_ids: [dupId],
    });

    const res = await callImport();
    const body = (await res.json()) as ImportRouteResponse;

    expect(body.created).toBe(1);
    expect(body.errors).toEqual([]);
    expect(body.duplicateRowIds.sort()).toEqual(['inst-1', 'inst-2']);
    const rows = mocks.saved!.newTransactions;
    expect(rows.find((t) => t.rowId === 'inst-1')?.reviewStatus).toBe('skipped');
    expect(rows.find((t) => t.rowId === 'inst-2')?.reviewStatus).toBe('skipped');
  });
});

describe('POST /api/sessions/[id]/import — captures after the durable write', () => {
  it('captures aliases, decisions and ignores only AFTER the session file is written', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'r1', categoryId: 'cat-1', payeeName: 'Renamed' })],
    });

    await callImport();

    // The second write records whether the ledger capture went through.
    expect(mocks.calls).toEqual(['write', 'aliases', 'decisions', 'ignores', 'write']);
  });

  it('a save failure after YNAB accepted the writes is a 500 that says so, and captures nothing', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'r1', categoryId: 'cat-1' })],
    });
    mocks.createTransactions
      .mockReset()
      .mockResolvedValue({ transaction_ids: ['x'], duplicate_import_ids: [] });
    mocks.throwOnWrite = new Error('EIO: disk on fire');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await callImport();
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(500);
    expect(body).toMatchObject({ ynabWritten: true, created: 1, updated: 0 });
    expect(JSON.stringify(body)).not.toContain('disk on fire');
    expect(mocks.createTransactions).toHaveBeenCalledTimes(1);
    expect(mocks.captureAliases).not.toHaveBeenCalled();
    expect(mocks.captureDecisions).not.toHaveBeenCalled();
    expect(mocks.captureIgnores).not.toHaveBeenCalled();
    expect(mocks.calls).not.toContain('write');
    expect(spy).toHaveBeenCalled();

    spy.mockRestore();
  });

  it('a save failure BEFORE any YNAB write is the generic 500', async () => {
    mocks.session = makeSession({ newTransactions: [] });
    mocks.throwOnWrite = new Error('EIO');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await callImport();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Failed to import transactions' });
    expect(mocks.captureAliases).not.toHaveBeenCalled();
    expect(mocks.captureDecisions).not.toHaveBeenCalled();
    expect(mocks.captureIgnores).not.toHaveBeenCalled();

    spy.mockRestore();
  });
});

describe('POST /api/sessions/[id]/import — Skip = Ignore', () => {
  it('records every row the USER skipped as an ignore, after the durable write', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'new-1',
          categoryId: 'cat-1',
          provider: { ...newRow().provider, identifier: 'keep' },
        }),
        newRow({
          rowId: 'new-2',
          reviewStatus: 'skipped',
          provider: { ...newRow().provider, identifier: 'fee' },
        }),
      ],
    });

    await callImport();

    const drafts = itemAt(mocks.captureIgnores.mock.calls, 0)[0] as Array<Record<string, unknown>>;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ providerKey: `fee|${newRow().provider.date}` });
    expect(mocks.calls.indexOf('write')).toBeLessThan(mocks.calls.indexOf('ignores'));
  });

  it('records a row it marked skipped as a YNAB duplicate as an ignore, with its reason', async () => {
    // YNAB keeps the import id of a transaction deleted in YNAB: without the record this row
    // would be offered as new on every sync and refused again, with nothing said.
    const dupProvider = { ...newRow().provider, identifier: 'dup' };
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'new-1', categoryId: 'cat-1', provider: dupProvider })],
    });
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: [],
      duplicate_import_ids: [generateImportId(dupProvider, 'hapoalim')!],
    });

    await callImport();

    expect(mocks.saved!.newTransactions[0]).toMatchObject({
      reviewStatus: 'skipped',
      duplicateImportId: true,
    });
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-poalim',
        providerKey: `dup|${dupProvider.date}`,
        bankAmount: -100000,
        description: dupProvider.description,
        reason: 'duplicate_import_id',
      },
    ]);
  });

  it('records nothing for an unconfirmed row a duplicate answer showed YNAB already has', async () => {
    const provider = { ...newRow().provider, identifier: 'landed' };
    mocks.session = makeSession({
      newTransactions: [
        newRow({ rowId: 'new-1', categoryId: 'cat-1', provider, createOutcomeUnknown: true }),
      ],
    });
    const id = generateImportId(provider, 'hapoalim')!;
    mocks.createTransactions.mockResolvedValue({ transaction_ids: [], duplicate_import_ids: [id] });
    liveInYnab(id);

    await callImport();

    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('imported');
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([]);
  });

  it('is non-fatal: an ignore-capture failure does not fail the import', async () => {
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('disk full'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.session = makeSession({
      newTransactions: [
        newRow({ rowId: 'new-1', categoryId: 'cat-1' }),
        newRow({ rowId: 'new-2', reviewStatus: 'skipped' }),
      ],
    });

    const res = await callImport();

    expect(res.status).toBe(200);
    expect(mocks.saved?.status).toBe('imported');
  });
});

describe('POST /api/sessions/[id]/import — a batch create with no clear answer', () => {
  // A charge still pending at the card company carries no bank identifier, so its create has no
  // import id and YNAB cannot recognise a second copy of it.
  const { identifier: _dropped, ...noIdProvider } = newRow().provider;
  const withId = () => newRow({ rowId: 'with-id', categoryId: 'cat-1' });
  const withoutId = () =>
    newRow({
      rowId: 'no-id',
      categoryId: 'cat-1',
      provider: { ...noIdProvider, date: '2026-05-11', amount: -61 },
    });
  const noIdTransfer = (over: Partial<SyncSessionCandidate> = {}) =>
    newRow({
      rowId: 'xfer-1',
      transferPayeeId: 'tp-oz',
      transferAccountName: 'One Zero',
      provider: { ...noIdProvider, date: '2026-05-12', amount: -500 },
      ...over,
    });
  const sentRows = (call = 0): YnabCreateTransaction[] =>
    itemAt(mocks.createTransactions.mock.calls, call)[1] as YnabCreateTransaction[];

  it.each([
    ['a timeout', new Error('YNAB API request timed out after 30000ms')],
    ['a network failure', new TypeError('fetch failed')],
    ['a 5xx answer', new Error('YNAB API error (503): Service Unavailable')],
  ])(
    'after %s, marks every row it sent as unconfirmed and leaves it approved',
    async (_, failure) => {
      mocks.session = makeSession({ newTransactions: [withId(), withoutId(), noIdTransfer()] });
      mocks.createTransactions.mockRejectedValue(failure);

      const body = (await (await callImport()).json()) as ImportRouteResponse;

      expect(body.created).toBe(0);
      expect(body.errors).toEqual([
        {
          rowId: 'batch-create',
          error: expect.stringContaining('YNAB may have saved these rows anyway'),
        },
      ]);
      expect(mocks.saved!.status).toBe('partially_imported');
      expect(
        mocks.saved!.newTransactions.map((t) => [t.rowId, t.reviewStatus, t.createOutcomeUnknown])
      ).toEqual([
        ['with-id', 'approved', true],
        ['no-id', 'approved', true],
        ['xfer-1', 'approved', true],
      ]);
    }
  );

  it('marks nothing when YNAB refused the batch with a 4xx answer: nothing was written', async () => {
    mocks.session = makeSession({ newTransactions: [withId(), withoutId()] });
    mocks.createTransactions.mockRejectedValue(new Error('YNAB API error (400): bad request'));

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.errors.map((e) => e.rowId)).toEqual(['batch-create']);
    expect(itemAt(body.errors, 0).error).not.toContain('may have saved');
    expect(mocks.saved!.newTransactions.map((t) => t.createOutcomeUnknown)).toEqual([
      undefined,
      undefined,
    ]);
  });

  const withIdImportId = () => generateImportId(withId().provider, 'hapoalim')!;
  const duplicateOf = (...ids: string[]) =>
    mocks.createTransactions.mockResolvedValue({ transaction_ids: [], duplicate_import_ids: ids });

  it('on the retry, holds back an unconfirmed row that has no import id and never sends it', async () => {
    mocks.session = makeSession({
      newTransactions: [
        { ...withId(), createOutcomeUnknown: true },
        { ...withoutId(), createOutcomeUnknown: true },
      ],
    });
    const id = withIdImportId();
    duplicateOf(id);
    liveInYnab(id);

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(sentRows()).toEqual([expect.objectContaining({ import_id: id })]);
    expect(body.errors).toEqual([
      { rowId: 'no-id', error: expect.stringContaining('held back so it is not created twice') },
    ]);
    const [kept, held] = mocks.saved!.newTransactions;
    expect(held).toMatchObject({ reviewStatus: 'approved', createOutcomeUnknown: true });
    // A live transaction in the account carries the id: the unanswered attempt saved it.
    expect(kept).toMatchObject({ reviewStatus: 'imported' });
    expect(kept).not.toHaveProperty('createOutcomeUnknown');
    expect(kept).not.toHaveProperty('duplicateImportId');
    expect(body.created).toBe(1);
    // A confirmed row is in neither duplicate list: the two always agree.
    expect(body.duplicateRowIds).toEqual([]);
    expect(body.duplicateImportIds).toEqual([]);
    expect(mocks.saved!.status).toBe('partially_imported');
    // Read back from this account, from the row's date, inside the lock before the write.
    expect(mocks.getTransactions).toHaveBeenCalledWith('last-used', {
      accountId: 'acct-poalim',
      sinceDate: withId().provider.date,
    });
    expect(mocks.calls.indexOf('read-back')).toBeLessThan(mocks.calls.indexOf('write'));
  });

  it('a duplicate answer with NO live copy is the deleted-in-YNAB case: skipped, recorded with its reason', async () => {
    // The id may be one YNAB remembers from a transaction deleted in YNAB: a
    // "duplicate" alone proves nothing about the lost attempt.
    mocks.session = makeSession({ newTransactions: [{ ...withId(), createOutcomeUnknown: true }] });
    const id = withIdImportId();
    duplicateOf(id);

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body).toMatchObject({
      created: 0,
      errors: [],
      duplicateRowIds: ['with-id'],
      duplicateImportIds: [id],
    });
    expect(mocks.saved!.newTransactions[0]).toMatchObject({
      reviewStatus: 'skipped',
      duplicateImportId: true,
    });
    expect(mocks.saved!.newTransactions[0]).not.toHaveProperty('createOutcomeUnknown');
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ reason: 'duplicate_import_id' }),
    ]);
  });

  it('only a LIVE transaction in this account with that exact import id confirms the row', async () => {
    mocks.session = makeSession({ newTransactions: [{ ...withId(), createOutcomeUnknown: true }] });
    const id = withIdImportId();
    duplicateOf(id);
    mocks.getTransactions.mockResolvedValue({
      transactions: [
        { id: 'gone', account_id: 'acct-poalim', import_id: id, deleted: true },
        { id: 'other-acct', account_id: 'acct-other', import_id: id, deleted: false },
        { id: 'other-id', account_id: 'acct-poalim', import_id: `${id}9`, deleted: false },
      ],
      server_knowledge: 0,
    });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.created).toBe(0);
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('skipped');
  });

  it('one live copy confirms ONE of two unconfirmed rows sharing an import id; the other is a duplicate', async () => {
    // Two rows with one identifier, date and amount build one import id. The unanswered attempt
    // left one live transaction with it: that confirms one row, never both.
    const shared = { ...newRow().provider, identifier: 'twin' };
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          rowId: 'twin-1',
          categoryId: 'cat-1',
          provider: shared,
          createOutcomeUnknown: true,
        }),
        newRow({
          rowId: 'twin-2',
          categoryId: 'cat-1',
          provider: shared,
          createOutcomeUnknown: true,
        }),
      ],
    });
    const id = generateImportId(shared, 'hapoalim')!;
    duplicateOf(id);
    liveInYnab(id);

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body).toEqual({
      created: 1,
      updated: 0,
      errors: [],
      duplicateImportIds: [id],
      duplicateRowIds: ['twin-2'],
    });
    const [first, second] = mocks.saved!.newTransactions;
    expect(first).toMatchObject({ rowId: 'twin-1', reviewStatus: 'imported' });
    expect(first).not.toHaveProperty('createOutcomeUnknown');
    expect(first).not.toHaveProperty('duplicateImportId');
    expect(second).toMatchObject({
      rowId: 'twin-2',
      reviewStatus: 'skipped',
      duplicateImportId: true,
    });
    expect(second).not.toHaveProperty('createOutcomeUnknown');
    expect(mocks.saved!.status).toBe('imported');
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        providerKey: `twin|${shared.date}`,
        reason: 'duplicate_import_id',
      }),
    ]);
  });

  it('when the read-back fails, the row stays approved and unconfirmed, with a per-row error', async () => {
    mocks.session = makeSession({ newTransactions: [{ ...withId(), createOutcomeUnknown: true }] });
    duplicateOf(withIdImportId());
    mocks.getTransactions.mockRejectedValue(new Error('YNAB API request timed out after 30000ms'));

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body).toMatchObject({ created: 0, duplicateRowIds: [], duplicateImportIds: [] });
    expect(body.errors).toEqual([
      { rowId: 'with-id', error: expect.stringContaining('could not confirm') },
    ]);
    expect(mocks.saved!.newTransactions[0]).toMatchObject({
      reviewStatus: 'approved',
      createOutcomeUnknown: true,
    });
    expect(mocks.saved!.newTransactions[0]).not.toHaveProperty('duplicateImportId');
    expect(mocks.saved!.status).toBe('partially_imported');
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([]);
  });

  it('never confirms a row that YNAB already refused as a duplicate before, even if the id reads live', async () => {
    mocks.session = makeSession({
      newTransactions: [{ ...withId(), createOutcomeUnknown: true, duplicateImportId: true }],
    });
    const id = withIdImportId();
    duplicateOf(id);
    liveInYnab(id);

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.created).toBe(0);
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('skipped');
    expect(mocks.getTransactions).not.toHaveBeenCalled();
  });

  it('an ordinary duplicate (no unanswered attempt) needs no read-back', async () => {
    mocks.session = makeSession({ newTransactions: [withId()] });
    duplicateOf(withIdImportId());

    await callImport();

    expect(mocks.getTransactions).not.toHaveBeenCalled();
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('skipped');
  });

  it('holds back an unconfirmed TRANSFER with no import id the same way', async () => {
    mocks.session = makeSession({
      newTransactions: [noIdTransfer({ createOutcomeUnknown: true }), withId()],
    });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(sentRows()).toHaveLength(1);
    expect(sentRows()[0]).not.toHaveProperty('payee_id');
    expect(body.errors.map((e) => e.rowId)).toEqual(['xfer-1']);
    expect(mocks.saved!.newTransactions.map((t) => t.reviewStatus)).toEqual([
      'approved',
      'imported',
    ]);
  });

  it('creates an unconfirmed row whose import id YNAB does not know yet, and clears the mark', async () => {
    mocks.session = makeSession({
      newTransactions: [{ ...withId(), createOutcomeUnknown: true }],
    });
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: ['t1'],
      duplicate_import_ids: [],
    });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body).toMatchObject({ created: 1, errors: [], duplicateRowIds: [] });
    expect(mocks.saved!.newTransactions[0]).toMatchObject({ reviewStatus: 'imported' });
    expect(mocks.saved!.newTransactions[0]).not.toHaveProperty('createOutcomeUnknown');
    expect(mocks.saved!.status).toBe('imported');
  });

  it('still sends a row without an import id that was never in an unanswered batch', async () => {
    mocks.session = makeSession({ newTransactions: [withoutId()] });
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: ['t1'],
      duplicate_import_ids: [],
    });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(sentRows()).toHaveLength(1);
    expect(sentRows()[0]).not.toHaveProperty('import_id');
    expect(body).toMatchObject({ created: 1, errors: [] });
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('imported');
  });

  it('keeps the earlier marks when the retry is itself refused', async () => {
    mocks.session = makeSession({
      newTransactions: [{ ...withId(), createOutcomeUnknown: true }],
    });
    mocks.createTransactions.mockRejectedValue(new Error('YNAB API error (429): Too many'));

    await callImport();

    expect(mocks.saved!.newTransactions[0]).toMatchObject({
      reviewStatus: 'approved',
      createOutcomeUnknown: true,
    });
  });

  it('a save failure after a create with no clear answer is a 500 that says not to re-import', async () => {
    mocks.session = makeSession({ newTransactions: [withoutId()] });
    mocks.createTransactions.mockRejectedValue(
      new Error('YNAB API request timed out after 30000ms')
    );
    mocks.throwOnWrite = new Error('EIO: disk on fire');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await callImport();
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(500);
    expect(body).toMatchObject({ ynabMayHaveWritten: true, created: 0, updated: 0 });
    expect(body).not.toHaveProperty('ynabWritten');
    expect(String(body.error)).toContain('do NOT re-import');
    expect(JSON.stringify(body)).not.toContain('disk on fire');
    spy.mockRestore();
  });

  it('a lost save after an unanswered create AND a written update carries both flags', async () => {
    mocks.session = makeSession({
      newTransactions: [withoutId()],
      pendingUpdates: [pendingRow({ categoryId: 'cat-1' })],
    });
    mocks.createTransactions.mockRejectedValue(
      new Error('YNAB API request timed out after 30000ms')
    );
    mocks.throwOnWrite = new Error('EIO');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await callImport();
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(500);
    expect(body).toMatchObject({
      ynabWritten: true,
      ynabMayHaveWritten: true,
      created: 0,
      updated: 1,
    });
    expect(String(body.error)).toContain('do NOT re-import');
    expect(String(body.error)).toContain('Sync this account again');
    spy.mockRestore();
  });
});

describe('POST /api/sessions/[id]/import — retention (DECISIONS #125)', () => {
  it('stamps when a fully imported session finished, and schedules a background prune after the captures', async () => {
    vi.mocked(scheduleSessionPrune).mockClear();
    vi.mocked(scheduleSessionPrune).mockImplementation(() => void mocks.calls.push('prune'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ categoryId: 'cat-1' })] });
    const before = Date.now();

    const res = await callImport();

    expect(res.status).toBe(200);
    expect(mocks.saved!.status).toBe('imported');
    expect(Date.parse(mocks.saved!.finishedAt!)).toBeGreaterThanOrEqual(before);
    expect(mocks.calls).toEqual(['write', 'aliases', 'decisions', 'ignores', 'write', 'prune']);
  });

  it('leaves a partially imported session without a finish time: it is still open', async () => {
    mocks.updateTransaction.mockReset().mockRejectedValue(new Error('YNAB 500'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ categoryId: 'cat-1' })] });
    await callImport();
    expect(mocks.saved?.status).toBe('partially_imported');
    expect(mocks.saved?.finishedAt).toBeUndefined();
  });
});

describe('POST /api/sessions/[id]/import — what the captures tell the person (DECISIONS #134)', () => {
  const imported = () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ rowId: 'r1', categoryId: 'cat-1', payeeName: 'Renamed' })],
    });
  };
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('says nothing extra when every capture went through', async () => {
    imported();

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body).not.toHaveProperty('storeNotices');
  });

  it('says the ledger capture failed, and still answers the import as done', async () => {
    quiet();
    imported();
    mocks.captureIgnores
      .mockReset()
      .mockRejectedValue(new Error('EACCES: data/sync-decisions.json'));

    const res = await callImport();
    const body = (await res.json()) as ImportRouteResponse;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ created: 2, errors: [] });
    expect(body.storeNotices).toEqual([{ store: 'ledger', kind: 'capture-failed' }]);
    expect(JSON.stringify(body)).not.toContain('EACCES');
  });

  it('says the alias capture failed, apart from the ledger', async () => {
    quiet();
    imported();
    mocks.captureAliases.mockReset().mockRejectedValue(new Error('EIO'));

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.storeNotices).toEqual([{ store: 'aliases', kind: 'capture-failed' }]);
  });

  it('names where a ledger it could not use was set aside, from the project root', async () => {
    imported();
    mocks.captureDecisions
      .mockReset()
      .mockImplementation(async (_drafts: unknown, _now?: number, onKept?: KeptListener) => {
        onKept?.({
          kind: 'set-aside',
          path: `${PROJECT_ROOT}/data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json`,
        });
        return 1;
      });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.storeNotices).toEqual([
      {
        store: 'ledger',
        kind: 'set-aside',
        keptPath: 'data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json',
      },
    ]);
    expect(JSON.stringify(body)).not.toContain(PROJECT_ROOT);
  });

  it('names the copy of an alias file that held a part it could not keep', async () => {
    imported();
    mocks.captureAliases
      .mockReset()
      .mockImplementation(async (_pairs: unknown, _now?: number, onKept?: KeptListener) => {
        onKept?.({
          kind: 'before-drop',
          path: `${PROJECT_ROOT}/config/backups/payee-aliases.before-drop-2026-06-01T09-00-00-000Z.json`,
        });
        return 1;
      });

    const body = (await (await callImport()).json()) as ImportRouteResponse;

    expect(body.storeNotices).toEqual([
      {
        store: 'aliases',
        kind: 'before-drop',
        keptPath: 'config/backups/payee-aliases.before-drop-2026-06-01T09-00-00-000Z.json',
      },
    ]);
  });
});

describe('POST /api/sessions/[id]/import — whether the ledger capture went through is recorded', () => {
  const imported = () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({ rowId: 'r1', categoryId: 'cat-1' }),
        newRow({ rowId: 'r2', reviewStatus: 'skipped' }),
      ],
    });
  };
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('records that it did, after the captures', async () => {
    imported();

    await callImport();

    expect(mocks.saved).toMatchObject({ status: 'imported', ledgerCaptured: true });
  });

  it('records that it did not when either ledger capture failed, so a later close retries it', async () => {
    quiet();
    imported();
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('EIO'));

    await callImport();

    expect(mocks.saved).toMatchObject({ status: 'imported', ledgerCaptured: false });
  });

  it('counts only the ledger: a failed alias capture is not one a close could retry', async () => {
    quiet();
    imported();
    mocks.captureAliases.mockReset().mockRejectedValue(new Error('EIO'));

    await callImport();

    expect(mocks.saved?.ledgerCaptured).toBe(true);
  });

  it('still answers the import as done when the record itself cannot be saved', async () => {
    quiet();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    imported();
    // The captures run between the two writes: make the second one fail.
    mocks.captureIgnores.mockReset().mockImplementation(async () => {
      mocks.throwOnWrite = new Error('EIO');
      return 1;
    });

    const res = await callImport();

    expect(res.status).toBe(200);
    expect(((await res.json()) as ImportRouteResponse).created).toBe(2);
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'could not record whether the ledger capture went through'
    );
  });
});

describe('POST /api/sessions/[id]/import — what an import leaves behind (DECISIONS #174)', () => {
  const log = logCapture();
  beforeEach(() => log.start());
  afterEach(() => log.stop());

  const ACCOUNT = '11111111-aaaa-4aaa-8aaa-111111111111';
  const CREATED = '22222222-bbbb-4bbb-8bbb-222222222222';
  const MIRROR = '33333333-cccc-4ccc-8ccc-333333333333';
  const LIVE = '44444444-dddd-4ddd-8ddd-444444444444';
  // YNAB's id of a scheduled occurrence: a UUID and a date.
  const UPDATED = '55555555-eeee-4eee-8eee-555555555555_2026-05-12';
  // Every text of a row, each unlike anything the app writes itself.
  const PRIVATE = ['Zebra Bakery', 'quagga memo', 'okapi description', '7391'];

  const secretRow = (over: Partial<SyncSessionCandidate> = {}) =>
    newRow({
      rowId: 'new-1',
      categoryId: 'cat-1',
      payeeName: 'Zebra Bakery',
      memo: 'quagga memo',
      provider: {
        date: '2026-05-10',
        amount: -7391,
        description: 'okapi description',
        identifier: 'id-1',
        type: 'normal',
      },
      ...over,
    });
  const update = (over: Partial<SyncSessionPendingUpdate> = {}) =>
    pendingRow({
      rowId: 'upd-1',
      categoryId: 'cat-1',
      ynabTransaction: { ...pendingRow().ynabTransaction, id: UPDATED },
      ...over,
    });
  const answered = (over: Record<string, unknown> = {}) =>
    mocks.createTransactions.mockResolvedValue({
      transaction_ids: [CREATED, MIRROR],
      transactions: [
        { id: CREATED, account_id: ACCOUNT },
        { id: MIRROR, account_id: 'another-account' },
      ],
      duplicate_import_ids: [],
      ...over,
    });
  const inYnab = (over: Partial<SyncSession>) => {
    mocks.session = makeSession({ ynabAccountId: ACCOUNT, ...over });
  };
  const events = async (prefix = 'import.') =>
    (await log.records()).filter((r) => r.event.startsWith(prefix));

  it('keeps the attempt on the session: when, under which trace, and the YNAB ids it wrote', async () => {
    inYnab({ newTransactions: [secretRow()], pendingUpdates: [update()] });
    answered();

    const res = await callImport();

    const attempt = itemAt(mocks.saved!.importAttempts ?? [], 0);
    expect(attempt).toEqual({
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      traceId: res.headers.get('x-trace-id'),
      created: [CREATED],
      updated: [UPDATED],
      errors: [],
    });
  });

  it('adds a second attempt after the first, and never changes the first', async () => {
    const first = { at: '2026-06-01T00:00:00.000Z', created: [], updated: [], errors: [] };
    inYnab({ newTransactions: [secretRow()], importAttempts: [first] });
    answered();

    await callImport();

    expect(mocks.saved!.importAttempts).toHaveLength(2);
    expect(itemAt(mocks.saved!.importAttempts ?? [], 0)).toEqual(first);
  });

  it('records the id of a row an earlier, unanswered attempt had created', async () => {
    const row = secretRow({ createOutcomeUnknown: true });
    const importId = generateImportId(row.provider, 'hapoalim')!;
    inYnab({ newTransactions: [row] });
    answered({ transaction_ids: [], transactions: [], duplicate_import_ids: [importId] });
    mocks.getTransactions.mockResolvedValue({
      transactions: [{ id: LIVE, account_id: ACCOUNT, import_id: importId, deleted: false }],
      server_knowledge: 0,
    });

    await callImport();

    expect(itemAt(mocks.saved!.importAttempts ?? [], 0).created).toEqual([LIVE]);
  });

  it('logs the start, the ids as YNAB accepts them, and the end', async () => {
    inYnab({ newTransactions: [secretRow()], pendingUpdates: [update()] });
    answered();

    const res = await callImport();

    const records = await events();
    expect(records.map((r) => [r.event, r.attrs])).toEqual([
      ['import.started', { creates: 1, updates: 1 }],
      ['import.accepted', { change: 'create', ids: CREATED }],
      ['import.accepted', { change: 'update', ids: UPDATED }],
      [
        'import.completed',
        { status: 'imported', created: 1, updated: 1, duplicates: 0, failed: 0 },
      ],
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        sessionId: 's1',
        accountId: ACCOUNT,
        traceId: res.headers.get('x-trace-id'),
      });
    }
  });

  const failsWith = (code: string, rowId: string, rowIds?: string[]) => ({ code, rowId, rowIds });
  it.each([
    [
      'a row the app itself refuses',
      () => inYnab({ newTransactions: [secretRow({ categoryId: null })] }),
      failsWith('IMPORT_ROW_REFUSED', 'new-1'),
    ],
    [
      'a create YNAB refused',
      () => {
        inYnab({ newTransactions: [secretRow()] });
        mocks.createTransactions.mockRejectedValue(
          new Error('YNAB API error (400): Zebra Bakery is not allowed')
        );
      },
      failsWith('IMPORT_CREATE_REFUSED', 'batch-create', ['new-1']),
    ],
    [
      'a create YNAB did not answer',
      () => {
        inYnab({ newTransactions: [secretRow()] });
        mocks.createTransactions.mockRejectedValue(new TypeError('fetch failed'));
      },
      failsWith('IMPORT_CREATE_UNANSWERED', 'batch-create', ['new-1']),
    ],
    [
      'an unconfirmed row with no import id',
      () => {
        const { identifier: _none, ...provider } = secretRow().provider;
        inYnab({ newTransactions: [secretRow({ createOutcomeUnknown: true, provider })] });
      },
      failsWith('IMPORT_ROW_HELD', 'new-1'),
    ],
    [
      'an unconfirmed row that could not be looked up',
      () => {
        const row = secretRow({ createOutcomeUnknown: true });
        inYnab({ newTransactions: [row] });
        answered({
          transaction_ids: [],
          transactions: [],
          duplicate_import_ids: [generateImportId(row.provider, 'hapoalim')],
        });
        mocks.getTransactions.mockRejectedValue(new Error('YNAB API error (500): down'));
      },
      failsWith('IMPORT_ROW_UNCONFIRMED', 'new-1'),
    ],
    [
      'an update that failed',
      () => {
        inYnab({ pendingUpdates: [update()] });
        mocks.updateTransaction.mockRejectedValue(new Error('YNAB API error (404): gone'));
      },
      failsWith('IMPORT_UPDATE_FAILED', 'upd-1'),
    ],
    [
      'a split YNAB did not apply',
      () => {
        inYnab({
          pendingUpdates: [
            update({
              categoryId: null,
              splitLines: [
                {
                  lineId: 'sl-1',
                  categoryId: 'cat-1',
                  categoryName: 'A',
                  amount: -44000,
                  memo: null,
                },
                {
                  lineId: 'sl-2',
                  categoryId: 'cat-2',
                  categoryName: 'B',
                  amount: -44000,
                  memo: null,
                },
              ],
            }),
          ],
        });
        mocks.getTransactionById.mockResolvedValue({ transaction: { subtransactions: [] } });
      },
      failsWith('IMPORT_SPLIT_NOT_APPLIED', 'upd-1'),
    ],
  ])(
    'gives %s its code, on the session and in the log',
    async (_what, arrange, { code, rowId, rowIds }) => {
      arrange();

      const res = await callImport();

      const body = (await res.json()) as ImportRouteResponse;
      const attempt = itemAt(mocks.saved!.importAttempts ?? [], 0);
      // The answer keeps its shape; the session keeps the text the person was shown, with its code.
      expect(body.errors).toEqual([{ rowId, error: expect.any(String) }]);
      expect(attempt.errors).toEqual([
        { rowId, ...(rowIds ? { rowIds } : {}), code, error: itemAt(body.errors, 0).error },
      ]);
      const failed = (await events()).filter((r) => r.event === 'import.rows_failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        level: 'warn',
        error: { code },
        attrs: { rows: 1, rowIds: rowIds?.join(' ') ?? rowId },
      });
      expect((await events()).at(-1)).toMatchObject({
        event: 'import.completed',
        attrs: { status: 'partially_imported', failed: 1 },
      });
      const text = await log.text();
      for (const secret of PRIVATE) expect(text).not.toContain(secret);
    }
  );

  it('logs rows that failed alike as one record that names them all', async () => {
    inYnab({
      newTransactions: [
        secretRow({ rowId: 'new-1', categoryId: null }),
        secretRow({ rowId: 'new-2', categoryId: null }),
      ],
    });

    await callImport();

    const failed = (await events()).filter((r) => r.event === 'import.rows_failed');
    expect(failed.map((r) => r.attrs)).toEqual([{ rows: 2, rowIds: 'new-1 new-2' }]);
  });

  it('gives rows that failed for different reasons a record each', async () => {
    inYnab({
      pendingUpdates: ['upd-1', 'upd-2', 'upd-3'].map((rowId) =>
        update({ rowId, ynabTransaction: { ...pendingRow().ynabTransaction, id: `y-${rowId}` } })
      ),
    });
    mocks.updateTransaction
      .mockRejectedValueOnce(new Error('YNAB API error (404): gone'))
      .mockRejectedValueOnce(new Error('YNAB API error (404): gone'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));

    await callImport();

    const failed = (await events()).filter((r) => r.event === 'import.rows_failed');
    expect(failed.map((r) => [r.attrs, r.error?.message])).toEqual([
      [{ rows: 2, rowIds: 'upd-1 upd-2' }, expect.stringContaining('404')],
      [{ rows: 1, rowIds: 'upd-3' }, 'fetch failed'],
    ]);
  });

  it('counts and names every row of a batch YNAB refused', async () => {
    inYnab({ newTransactions: [secretRow(), secretRow({ rowId: 'new-2' })] });
    mocks.createTransactions.mockRejectedValue(new Error('YNAB API error (400): no'));

    const res = await callImport();

    // The answer keeps its one error for the batch.
    expect(((await res.json()) as ImportRouteResponse).errors).toEqual([
      { rowId: 'batch-create', error: expect.any(String) },
    ]);
    expect(itemAt(mocks.saved!.importAttempts ?? [], 0).errors).toEqual([
      {
        rowId: 'batch-create',
        rowIds: ['new-1', 'new-2'],
        code: 'IMPORT_CREATE_REFUSED',
        error: expect.any(String),
      },
    ]);
    const records = await events();
    expect(records.find((r) => r.event === 'import.rows_failed')?.attrs).toEqual({
      rows: 2,
      rowIds: 'new-1 new-2',
    });
    expect(records.at(-1)?.attrs).toMatchObject({ failed: 2 });
  });

  it('logs each update as YNAB accepts it, before the next one is sent', async () => {
    inYnab({
      pendingUpdates: ['upd-1', 'upd-2'].map((rowId) =>
        update({ rowId, ynabTransaction: { ...pendingRow().ynabTransaction, id: `y-${rowId}` } })
      ),
    });
    const loggedBefore: unknown[] = [];
    mocks.updateTransaction.mockImplementation(async () => {
      loggedBefore.push(
        (await events()).filter((r) => r.event === 'import.accepted').map((r) => r.attrs?.ids)
      );
      return {};
    });

    await callImport();

    expect(loggedBefore).toEqual([[], ['y-upd-1']]);
  });

  it('logs the failed rows and the confirmed ids even when the session cannot be saved', async () => {
    const row = secretRow({ createOutcomeUnknown: true });
    const importId = generateImportId(row.provider, 'hapoalim')!;
    inYnab({ newTransactions: [row], pendingUpdates: [update()] });
    answered({ transaction_ids: [], transactions: [], duplicate_import_ids: [importId] });
    mocks.getTransactions.mockResolvedValue({
      transactions: [{ id: LIVE, account_id: ACCOUNT, import_id: importId, deleted: false }],
      server_knowledge: 0,
    });
    mocks.updateTransaction.mockRejectedValue(new Error('YNAB API error (404): gone'));
    mocks.throwOnWrite = new Error('EIO: disk on fire');

    expect((await callImport()).status).toBe(500);

    const records = await events();
    expect(records.map((r) => [r.event, r.error?.code, r.attrs?.ids ?? r.attrs?.rowIds])).toEqual([
      ['import.started', undefined, undefined],
      ['import.accepted', undefined, LIVE],
      ['import.rows_failed', 'IMPORT_UPDATE_FAILED', 'upd-1'],
      ['import.not_saved', 'IMPORT_NOT_SAVED', undefined],
    ]);
    expect(records[1]?.attrs).toEqual({ change: 'confirmed', ids: LIVE });
  });

  it('leaves the ids YNAB accepted in the log when the session cannot be saved', async () => {
    inYnab({ newTransactions: [secretRow()], pendingUpdates: [update()] });
    answered();
    mocks.throwOnWrite = Object.assign(new Error('EIO: disk on fire'), { code: 'EIO' });

    const res = await callImport();

    expect(res.status).toBe(500);
    const records = await events();
    expect(records.filter((r) => r.event === 'import.accepted').map((r) => r.attrs?.ids)).toEqual([
      CREATED,
      UPDATED,
    ]);
    expect(records.at(-1)).toMatchObject({
      event: 'import.not_saved',
      level: 'error',
      sessionId: 's1',
      attrs: { created: 1, updated: 1, unanswered: false },
      error: { code: 'IMPORT_NOT_SAVED', message: 'EIO: disk on fire', errno: 'EIO' },
    });
  });

  it('says so when a store capture, or the note about it, could not be saved', async () => {
    inYnab({ newTransactions: [secretRow({ reviewStatus: 'skipped' })] });
    mocks.captureIgnores.mockReset().mockImplementation(async () => {
      mocks.throwOnWrite = new Error('EIO');
      throw new Error('EACCES');
    });

    expect((await callImport()).status).toBe(200);

    expect(
      (await events('store.')).map((r) => [r.event, r.sessionId, r.attrs, r.error?.code])
    ).toEqual([['store.capture_failed', 's1', { store: 'ledger' }, 'STORE_CAPTURE_FAILED']]);
    expect((await events()).at(-1)).toMatchObject({
      event: 'import.capture_unrecorded',
      level: 'warn',
      error: { code: 'SESSION_NOT_SAVED' },
    });
  });

  it('refuses import with 409 when session.budgetId differs from current getBudgetId()', async () => {
    const prevBudget = process.env.YNAB_BUDGET_ID;
    process.env.YNAB_BUDGET_ID = 'budget-new';
    try {
      mocks.session = makeSession({
        budgetId: 'budget-old',
        newTransactions: [newRow({ reviewStatus: 'approved' })],
      });

      const res = await callImport();
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; reason?: string };
      expect(body.reason).toBe('budgetMismatch');
      expect(body.error).toMatch(/budget-old/);
      expect(body.error).toMatch(/budget-new/);
      expect(mocks.createTransactions).not.toHaveBeenCalled();
      expect(mocks.updateTransaction).not.toHaveBeenCalled();
      // The log must NOT hold the budget IDs (logAs redaction).
      const rawLog = await log.text();
      expect(rawLog).toContain('Session was synced against a different YNAB budget');
      expect(rawLog).not.toContain('budget-old');
      expect(rawLog).not.toContain('budget-new');
    } finally {
      if (prevBudget === undefined) delete process.env.YNAB_BUDGET_ID;
      else process.env.YNAB_BUDGET_ID = prevBudget;
    }
  });

  it('imports to session.budgetId when it matches getBudgetId(), and falls back to getBudgetId() for legacy sessions without budgetId', async () => {
    const prevBudget = process.env.YNAB_BUDGET_ID;
    process.env.YNAB_BUDGET_ID = 'budget-match';
    try {
      answered();
      inYnab({
        budgetId: 'budget-match',
        newTransactions: [secretRow()],
      });
      const res1 = await callImport();
      expect(res1.status).toBe(200);
      expect(mocks.createTransactions).toHaveBeenCalledWith('budget-match', expect.any(Array));

      mocks.createTransactions.mockClear();
      answered();
      inYnab({
        newTransactions: [secretRow()],
      });
      expect(mocks.session).not.toHaveProperty('budgetId');
      const res2 = await callImport();
      expect(res2.status).toBe(200);
      expect(mocks.createTransactions).toHaveBeenCalledWith('budget-match', expect.any(Array));
    } finally {
      if (prevBudget === undefined) delete process.env.YNAB_BUDGET_ID;
      else process.env.YNAB_BUDGET_ID = prevBudget;
    }
  });

  it('returns reason alreadyImported vs superseded on 409 for finished sessions', async () => {
    mocks.session = makeSession({ status: 'imported' });
    const resImported = await callImport();
    expect(resImported.status).toBe(409);
    expect(await resImported.json()).toEqual({
      error: 'Session has already been imported',
      reason: 'alreadyImported',
    });

    mocks.session = makeSession({ status: 'closed', superseded: true });
    const resSuperseded = await callImport();
    expect(resSuperseded.status).toBe(409);
    expect(await resSuperseded.json()).toEqual({
      error: 'Session was superseded by a newer sync',
      reason: 'superseded',
    });
  });
});
