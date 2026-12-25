import { jest } from '@jest/globals';
import { mkdtemp, rm, readFile, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createSyncSession,
  generateSessionId,
  writeSyncSession,
  loadSyncSession,
  listSyncSessions,
  healLegacyPendingMemos,
  removeSyncSessionFiles,
  readSessionDirectory,
  sessionDirectorySignature,
  SESSION_SCHEMA_VERSION,
  SessionSchemaError,
  mergeFetchedRows,
  preserveReviewEdits,
  loadPriorSyncSession,
} from './session-writer.js';
import { buildAliasLookup } from './payee-aliases.js';
import { rowIsApprovable, providerKey } from './matcher.js';
import { buildDecisionLookup, DECISION_SCHEMA_VERSION } from './sync-decisions.js';
import type { CreateSyncSessionParams } from './session-writer.js';
import type { CategoryRules } from './category-rules.js';
import { buildSplitSuggestion } from './splits.js';
import { PRODUCT_NAME } from './product.js';
import {
  providerTx,
  ynabTx,
  session,
  pendingRow,
  candidateRow,
  recordsLoggedBy,
  itemAt,
} from './test-support/index.js';
import type {
  MatchResult,
  PayeeCategoryMapping,
  ProviderTransaction,
  ResolvedRowDirective,
  SplitShape,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
  YnabSubTransaction,
  YnabTransaction,
} from './types.js';

// --- helpers ---

// pinned: this file's historical defaults (identifier/date differ from the shared builder's own
// default; bare calls elsewhere in this file rely on them).
function makeTx(o: Partial<ProviderTransaction> = {}): ProviderTransaction {
  return providerTx({ date: '2026-02-01', identifier: 'tx-001', ...o });
}

// pinned: this file's historical defaults (id/date differ from the shared builder's own
// default).
function makeYnabTx(o: Partial<YnabTransaction> = {}): YnabTransaction {
  return ynabTx({ id: 'ynab-1', date: '2026-02-01', ...o });
}

function makeMatchResult(overrides: Partial<MatchResult> = {}): MatchResult {
  return {
    newTransactions: [makeTx()],
    matchedTransactions: [],
    pendingMatches: [],
    stats: { total: 1, new: 1, matched: 0, pending: 0 },
    ...overrides,
  };
}

function makeCategories(): SyncSessionCategory[] {
  return [
    {
      groupName: 'Monthly Bills',
      groupId: 'grp-1',
      categories: [{ id: 'cat-rent', name: 'Rent', fullName: 'Monthly Bills: Rent' }],
    },
  ];
}

function makePayeeCategoryMap(): Map<string, PayeeCategoryMapping> {
  const map = new Map<string, PayeeCategoryMapping>();
  map.set('test store', {
    payeeName: 'test store',
    originalPayeeName: 'Test Store',
    categoryId: 'cat-rent',
    categoryName: 'Rent',
    count: 5,
  });
  return map;
}

// A learned split shape for a recurring "Comms Co" bill (Internet + Phone), mirroring the
// realistic fixture in splits.test.ts. Keyed (in test Maps below) by its normalized payee name.
function makeSplitShape(overrides: Partial<SplitShape> = {}): SplitShape {
  return {
    payeeName: 'comms co',
    originalPayeeName: 'Comms Co',
    lines: [
      { categoryId: 'cat-internet', categoryName: 'Internet', amount: -173450, memo: null },
      { categoryId: 'cat-phone', categoryName: 'Phone', amount: -17880, memo: 'monthly' },
    ],
    total: -191330,
    date: '2026-05-01',
    count: 18,
    ...overrides,
  };
}

// A payee→category map entry whose categoryId is deliberately ABSENT from makeCategories()'s
// snapshot — standing in for YNAB's real "Split" pseudo-category (the id `buildPayeeCategoryMap`
// learns from a split's own history, which the budget cannot actually accept).
function makeUnassignablePayeeCategoryMap(): Map<string, PayeeCategoryMapping> {
  const map = makePayeeCategoryMap();
  map.set('comms co', {
    payeeName: 'comms co',
    originalPayeeName: 'Comms Co',
    categoryId: 'cat-split',
    categoryName: 'Split',
    count: 18,
  });
  return map;
}

function makeSubtransactions(): YnabSubTransaction[] {
  return [
    {
      id: 's1',
      amount: -50000,
      category_id: 'cat-internet',
      category_name: 'Internet',
      memo: null,
      payee_name: null,
      transfer_account_id: null,
    },
    {
      id: 's2',
      amount: -50000,
      category_id: 'cat-phone',
      category_name: 'Phone',
      memo: null,
      payee_name: null,
      transfer_account_id: null,
    },
  ];
}

function makeBaseParams() {
  return {
    matchResult: makeMatchResult(),
    provider: 'visaCal',
    ynabAccountId: 'acc-123',
    ynabAccountName: 'VISA-7103',
    fetchDateRange: { start: '2026-01-01', end: '2026-02-01' },
    categories: makeCategories(),
    payeeCategoryMap: makePayeeCategoryMap(),
    existingPayees: ['Test Store', 'Other Store'],
    skippedTransactions: [] as Array<{ transaction: ProviderTransaction; reason: string }>,
  };
}

// --- temp directory for file I/O tests ---

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ibs-test-'));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

// --- createSyncSession tests ---

describe('createSyncSession', () => {
  it('packages MatchResult into a SyncSession with correct fields', () => {
    const params = makeBaseParams();
    const session = createSyncSession(params);

    expect(session.id).toContain('visaCal');
    expect(session.id).toContain('7103');
    expect(session.createdAt).toBeTruthy();
    expect(session.provider).toBe('visaCal');
    expect(session.ynabAccountId).toBe('acc-123');
    expect(session.ynabAccountName).toBe('VISA-7103');
    expect(session.fetchDateRange).toEqual({ start: '2026-01-01', end: '2026-02-01' });
    expect(session.status).toBe('pending_review');
    expect(session.existingPayees).toEqual(['Test Store', 'Other Store']);
    expect(session.categories).toEqual(makeCategories());
  });

  it('keeps the run it came from and the rule behind each match', () => {
    const matchedBy = [{ ynabId: 'y-1', rule: 'ledger' as const }];
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ matchedBy }),
      origin: { traceId: 'a'.repeat(32), jobId: 'job-1' },
    });
    expect(session).toMatchObject({ traceId: 'a'.repeat(32), jobId: 'job-1', matchedBy });
  });

  it('names no run and no rule when it was given none', () => {
    const keys = Object.keys(
      createSyncSession({ ...makeBaseParams(), matchResult: makeMatchResult({ matchedBy: [] }) })
    );
    for (const key of ['traceId', 'jobId', 'matchedBy']) expect(keys).not.toContain(key);
  });

  it('populates stats from matchResult and skipped count', () => {
    const params = makeBaseParams();
    params.skippedTransactions = [
      { transaction: makeTx({ identifier: 'skip-1' }), reason: 'zero amount' },
    ];
    const session = createSyncSession(params);

    expect(session.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 1,
    });
  });

  it('auto-categorizes when payee is known in payeeCategoryMap', () => {
    const params = makeBaseParams();
    const session = createSyncSession(params);

    expect(session.newTransactions).toHaveLength(1);
    const candidate = session.newTransactions[0]!;
    expect(candidate.categoryId).toBe('cat-rent');
    expect(candidate.categoryName).toBe('Rent');
    expect(candidate.categorySuggestion).toEqual({
      categoryId: 'cat-rent',
      categoryName: 'Rent',
      source: 'payee_history',
      confidence: 'high',
      reason: 'Previously used 5 time(s) for "Test Store"',
    });
    expect(candidate.payeeName).toBe('Test Store');
    expect(candidate.payeeAutoResolved).toBe(false);
  });

  it('leaves category null for unknown payees', () => {
    const params = makeBaseParams();
    params.matchResult = makeMatchResult({
      newTransactions: [makeTx({ description: 'Unknown Shop' })],
    });
    const session = createSyncSession(params);

    const candidate = session.newTransactions[0]!;
    expect(candidate.categoryId).toBeNull();
    expect(candidate.categoryName).toBeNull();
    expect(candidate.categorySuggestion).toBeNull();
    expect(candidate.payeeName).toBe('Unknown Shop');
    expect(candidate.payeeAutoResolved).toBe(false);
  });

  it('generates unique rowIds for new transactions', () => {
    const params = makeBaseParams();
    params.matchResult = makeMatchResult({
      newTransactions: [
        makeTx({ identifier: 'tx-001' }),
        makeTx({ identifier: 'tx-002', description: 'Other' }),
        makeTx({ identifier: 'tx-003', description: 'Third' }),
      ],
      stats: { total: 3, new: 3, matched: 0, pending: 0 },
    });
    const session = createSyncSession(params);

    const ids = session.newTransactions.map((t) => t.rowId);
    expect(ids).toEqual(['new-1', 'new-2', 'new-3']);
  });

  it('generates unique rowIds for pending updates', () => {
    const params = makeBaseParams();
    params.matchResult = makeMatchResult({
      newTransactions: [],
      pendingMatches: [
        { provider: makeTx({ identifier: 'p1' }), ynab: makeYnabTx({ id: 'y1' }) },
        { provider: makeTx({ identifier: 'p2' }), ynab: makeYnabTx({ id: 'y2' }) },
      ],
      stats: { total: 2, new: 0, matched: 0, pending: 2 },
    });
    const session = createSyncSession(params);

    const ids = session.pendingUpdates.map((t) => t.rowId);
    expect(ids).toEqual(['upd-1', 'upd-2']);
    expect(session.pendingUpdates[0]!.ynabTransaction.id).toBe('y1');
  });

  it('handles empty match results', () => {
    const params = makeBaseParams();
    params.matchResult = makeMatchResult({
      newTransactions: [],
      matchedTransactions: [],
      pendingMatches: [],
      stats: { total: 0, new: 0, matched: 0, pending: 0 },
    });
    const session = createSyncSession(params);

    expect(session.newTransactions).toEqual([]);
    expect(session.pendingUpdates).toEqual([]);
    expect(session.skippedTransactions).toEqual([]);
    expect(session.stats.new).toBe(0);
  });

  it('includes skipped transactions with reasons', () => {
    const skippedTx = makeTx({ identifier: 'skip-1', amount: 0 });
    const params = makeBaseParams();
    params.skippedTransactions = [{ transaction: skippedTx, reason: 'zero amount' }];
    const session = createSyncSession(params);

    expect(session.skippedTransactions).toHaveLength(1);
    expect(session.skippedTransactions[0]).toEqual({
      transaction: skippedTx,
      reason: 'zero amount',
    });
  });

  it('converts payeeCategoryMap from Map to Array', () => {
    const params = makeBaseParams();
    const session = createSyncSession(params);

    expect(Array.isArray(session.payeeCategoryMap)).toBe(true);
    expect(session.payeeCategoryMap).toHaveLength(1);
    expect(session.payeeCategoryMap[0]!.payeeName).toBe('test store');
  });

  it('sets payeeAutoResolved true when resolved payee name differs from provider description', () => {
    const params = makeBaseParams();
    // Provider says "רולדין ירושלים" but YNAB knows it as "רולדין"
    // Both normalize differently: "רולדין ירושלים" vs "רולדין"
    params.payeeCategoryMap.set('רולדין ירושלים', {
      payeeName: 'רולדין ירושלים',
      originalPayeeName: 'רולדין',
      categoryId: 'cat-rent',
      categoryName: 'Going out/Dining Out',
      count: 3,
    });
    params.matchResult = makeMatchResult({
      newTransactions: [makeTx({ description: 'רולדין ירושלים' })],
    });
    const session = createSyncSession(params);
    const candidate = session.newTransactions[0]!;
    // Resolved to "רולדין" which normalizes differently from "רולדין ירושלים"
    expect(candidate.payeeName).toBe('רולדין');
    expect(candidate.payeeAutoResolved).toBe(true);
  });

  it('honours the injected clock (params.now) for the session id', () => {
    const params = makeBaseParams();
    const session = createSyncSession({ ...params, now: new Date('2026-05-31T10:00:07Z') });

    expect(session.id).toBe('2026-05-31T10-00-07_visaCal_7103');
  });
});

// --- generateSessionId ---
// Pinned formats: two syncs of the same account inside one minute must not collide (seconds
// granularity), and an account name that strips to '' (non-ASCII, e.g. Hebrew) must not
// collapse the suffix to '' either — that's how ids for two DIFFERENT accounts collided.
describe('generateSessionId', () => {
  const now = new Date('2026-05-31T10:00:07Z');
  const maxAccountId = 'aa000001-0000-4000-8000-000000000001';
  const poalimAccountId = 'aa000003-0000-4000-8000-000000000003';
  const oneZeroAccountId = 'aa000004-0000-4000-8000-000000000004';

  it('carries seconds, so two syncs of one account inside a minute get distinct ids', () => {
    expect(generateSessionId('max', 'Max - 7101 (A)', now, maxAccountId)).toBe(
      '2026-05-31T10-00-07_max_7101A'
    );
    expect(
      generateSessionId('max', 'Max - 7101 (A)', new Date('2026-05-31T10:00:08Z'), maxAccountId)
    ).not.toBe(generateSessionId('max', 'Max - 7101 (A)', now, maxAccountId));
  });

  it('falls back to the first 8 id chars when the account name has no ASCII to keep (a Hebrew name)', () => {
    expect(generateSessionId('hapoalim', 'חשבון עו"ש', now, poalimAccountId)).toBe(
      '2026-05-31T10-00-07_hapoalim_aa000003'
    );
  });

  it('two Hebrew-named accounts never share an id', () => {
    const a = generateSessionId('hapoalim', 'חשבון עו"ש', now, poalimAccountId);
    const b = generateSessionId('hapoalim', 'חשבון עו"ש', now, oneZeroAccountId);
    expect(a).not.toBe(b);
  });
});

// --- writeSyncSession / loadSyncSession tests ---

describe('writeSyncSession / loadSyncSession', () => {
  it('roundtrips a session through write and load', async () => {
    const params = makeBaseParams();
    const session = createSyncSession(params);

    const filePath = await writeSyncSession(session, tmpDir);
    expect(filePath).toContain(session.id);
    expect(filePath.endsWith('.json')).toBe(true);

    const loaded = await loadSyncSession(session.id, tmpDir);
    expect(loaded).toEqual(session);
  });

  it('throws when loading a non-existent session', async () => {
    await expect(loadSyncSession('does-not-exist', tmpDir)).rejects.toThrow();
  });

  // Atomicity itself is proven in write-json-atomic.test.ts; this pins that sessions go
  // through that helper (no temp file left beside the session).
  it('writes atomically: leaves no temp file behind', async () => {
    const session = createSyncSession(makeBaseParams());
    await writeSyncSession(session, tmpDir);
    expect(await readdir(tmpDir)).toEqual([`${session.id}.json`]);
  });
});

// --- listSyncSessions tests ---

describe('listSyncSessions', () => {
  it('returns empty array when directory does not exist', async () => {
    const nonExistentDir = path.join(tmpDir, 'no-such-dir');
    const sessions = await listSyncSessions(nonExistentDir);
    expect(sessions).toEqual([]);
  });

  it('returns empty array for empty directory', async () => {
    const params = makeBaseParams();
    const session = createSyncSession(params);
    const filePath = await writeSyncSession(session, tmpDir);
    await rm(filePath);

    const sessions = await listSyncSessions(tmpDir);
    expect(sessions).toEqual([]);
  });

  it('returns summaries sorted by createdAt descending', async () => {
    const params1 = makeBaseParams();
    const session1 = createSyncSession(params1);
    session1.id = 'session-older';
    session1.createdAt = '2026-02-01T10:00:00.000Z';

    const params2 = makeBaseParams();
    const session2 = createSyncSession(params2);
    session2.id = 'session-newer';
    session2.createdAt = '2026-02-07T14:30:00.000Z';

    await writeSyncSession(session1, tmpDir);
    await writeSyncSession(session2, tmpDir);

    const sessions = await listSyncSessions(tmpDir);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.id).toBe('session-newer');
    expect(sessions[1]!.id).toBe('session-older');

    // Verify summary fields
    expect(sessions[0]).toEqual({
      id: 'session-newer',
      createdAt: '2026-02-07T14:30:00.000Z',
      provider: 'visaCal',
      ynabAccountId: 'acc-123',
      ynabAccountName: 'VISA-7103',
      status: 'pending_review',
      stats: {
        totalFetched: 1,
        matched: 0,
        pendingMatches: 0,
        new: 1,
        skipped: 0,
      },
      waiting: { new: 1, pendingUpdates: 0 },
    });
  });

  it('summarises a partially_imported session by the rows still waiting, leaving stats as written', async () => {
    await writeSyncSession(
      session({
        id: 'partial',
        status: 'partially_imported',
        stats: { totalFetched: 3, matched: 0, pendingMatches: 1, new: 2, skipped: 0 },
        newTransactions: [
          candidateRow({ rowId: 'n1', reviewStatus: 'imported' }),
          candidateRow({ rowId: 'n2', reviewStatus: 'approved' }),
        ],
        pendingUpdates: [pendingRow({ rowId: 'p1', reviewStatus: 'imported' })],
      }),
      tmpDir
    );
    const [summary] = await listSyncSessions(tmpDir);
    expect(summary?.stats).toMatchObject({ new: 2, pendingMatches: 1 });
    expect(summary?.waiting).toEqual({ new: 1, pendingUpdates: 0 });
  });

  it('skips an unreadable or malformed file (with a console.error each) instead of failing the whole listing', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await writeSyncSession(session({ id: 'good' }), tmpDir);
      await writeFile(path.join(tmpDir, 'truncated.json'), '{"id":"x",', 'utf-8');
      await writeFile(path.join(tmpDir, 'empty-object.json'), '{}', 'utf-8');

      const sessions = await listSyncSessions(tmpDir);

      expect(sessions.map((s) => s.id)).toEqual(['good']);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('tells which files it left out, and not one that was removed meanwhile', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await writeSyncSession(session({ id: 'good' }), tmpDir);
    await writeFile(path.join(tmpDir, 'torn.json'), '{"id":"x",', 'utf-8');
    await writeFile(path.join(tmpDir, 'empty.json'), '{}', 'utf-8');
    const newer = { ...session({ id: 'newer' }), schemaVersion: 9 };
    await writeFile(path.join(tmpDir, 'newer.json'), JSON.stringify(newer), 'utf-8');
    await symlink(path.join(tmpDir, 'gone'), path.join(tmpDir, 'removed.json')); // ENOENT on read

    const { entries, skipped } = await readSessionDirectory(tmpDir);
    jest.restoreAllMocks();

    expect(entries.map((e) => e.fileId)).toEqual(['good']);
    expect([...skipped].sort()).toEqual(['empty.json', 'newer.json', 'torn.json']);
  });

  it('logs each file it leaves out, by the session it holds', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await writeFile(path.join(tmpDir, 'torn.json'), '{"id":"x",', 'utf-8');
    await writeFile(path.join(tmpDir, 'empty.json'), '{}', 'utf-8');
    const newer = { ...session({ id: 'newer' }), schemaVersion: 9 };
    await writeFile(path.join(tmpDir, 'newer.json'), JSON.stringify(newer), 'utf-8');

    const records = await recordsLoggedBy(() => listSyncSessions(tmpDir));
    jest.restoreAllMocks();

    expect(
      records
        .map((r) => [r.event, r.sessionId, r.attrs?.problem, r.error?.code])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
    ).toEqual([
      ['session.file_skipped', 'empty', 'malformed', 'SESSION_FILE_SKIPPED'],
      ['session.file_skipped', 'newer', 'schemaVersion', 'SESSION_FILE_SKIPPED'],
      ['session.file_skipped', 'torn', 'unreadable', 'SESSION_FILE_SKIPPED'],
    ]);
  });

  it('skips a file whose stats object is missing the counts every consumer reads (dashboard/plan/card views)', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await writeSyncSession(session({ id: 'good' }), tmpDir);
      await writeFile(
        path.join(tmpDir, 'empty-stats.json'),
        JSON.stringify({
          id: 's',
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'pending_review',
          stats: {},
        }),
        'utf-8'
      );

      const sessions = await listSyncSessions(tmpDir);

      expect(sessions.map((s) => s.id)).toEqual(['good']);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// --- Session JSON shape is stable; load→save is a non-destructive no-op ---

describe('session round-trip (no-op load does not mutate the JSON; additive-only)', () => {
  it('load → save reproduces byte-identical JSON and a deep-equal object', async () => {
    const session = createSyncSession(makeBaseParams());
    await writeSyncSession(session, tmpDir);
    const bytesBefore = await readFile(path.join(tmpDir, `${session.id}.json`), 'utf-8');

    // A "no-op load" followed by a save must not rewrite or reshape the file.
    const loaded = await loadSyncSession(session.id, tmpDir);
    await writeSyncSession(loaded, tmpDir);
    const bytesAfter = await readFile(path.join(tmpDir, `${session.id}.json`), 'utf-8');

    expect(loaded).toEqual(session);
    expect(bytesAfter).toBe(bytesBefore);
  });

  it('preserves unknown / future fields through a round-trip (additive-only, no stripping)', async () => {
    // Simulate a future phase adding a field the current type doesn't know about:
    // the writer/loader must NOT strip it (additive-only contract).
    const session = {
      ...createSyncSession(makeBaseParams()),
      _futureField: { phase: 8, note: 'additive' },
    } as unknown as Parameters<typeof writeSyncSession>[0];

    await writeSyncSession(session, tmpDir);
    const loaded = (await loadSyncSession(session.id, tmpDir)) as unknown as {
      _futureField?: unknown;
    };

    expect(loaded._futureField).toEqual({ phase: 8, note: 'additive' });
  });

  it('round-trips splitShapes / splitSuggestion / categoryLocked unchanged', async () => {
    const shape = makeSplitShape();
    const session = createSyncSession({
      ...makeBaseParams(),
      payeeCategoryMap: makeUnassignablePayeeCategoryMap(),
      splitShapes: new Map([['comms co', shape]]),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'Comms Co' })],
        pendingMatches: [
          {
            provider: makeTx({ identifier: 'p1', description: 'Test Store' }),
            ynab: makeYnabTx({ id: 'y1', subtransactions: makeSubtransactions() }),
          },
        ],
        stats: { total: 2, new: 1, matched: 0, pending: 1 },
      }),
    });

    await writeSyncSession(session, tmpDir);
    const loaded = await loadSyncSession(session.id, tmpDir);

    expect(loaded).toEqual(session);
    expect(loaded.splitShapes).toEqual([shape]);
    expect(loaded.newTransactions[0]!.splitSuggestion).toEqual(
      buildSplitSuggestion(shape, -100000)
    );
    expect(loaded.pendingUpdates[0]!.categoryLocked).toBe(true);
  });
});

// --- Payee aliases (consulted FIRST, before exact-history + substring) ---

describe('createSyncSession — payee aliases', () => {
  it('alias wins over a substring match', () => {
    // "בי דראגסטורס" is a known YNAB payee → substring of the bank desc, so the
    // substring branch WOULD resolve to it; the alias maps the full desc to "BE" instead.
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'בי דראגסטורס אשדוד' })],
      }),
      existingPayees: ['בי דראגסטורס'],
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס אשדוד': 'BE' } }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('BE');
    expect(c.payeeAutoResolved).toBe(true);
  });

  it('alias wins over an exact payee-history match (proves alias is checked FIRST)', () => {
    const pcm = makePayeeCategoryMap();
    // Exact-history entry keyed on the raw description → an OLD payee + category.
    pcm.set('פוליסת ביטוח', {
      payeeName: 'פוליסת ביטוח',
      originalPayeeName: 'Old Insurer',
      categoryId: 'cat-old',
      categoryName: 'OldCat',
      count: 2,
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'פוליסת ביטוח' })] }),
      payeeCategoryMap: pcm,
      payeeAliases: buildAliasLookup({ aliases: { 'פוליסת ביטוח': 'חברת ביטוח לדוגמה' } }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('חברת ביטוח לדוגמה'); // alias, not "Old Insurer"
    // category derives from the RESOLVED target (no history) — not the raw desc's old history
    expect(c.categoryId).toBeNull();
  });

  it('derives the category from the alias target’s history', () => {
    const pcm = makePayeeCategoryMap();
    pcm.set('be', {
      payeeName: 'be',
      originalPayeeName: 'BE',
      categoryId: 'cat-grocery',
      categoryName: 'Groceries',
      count: 4,
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      // The resolved category must be present in the snapshot to stay ASSIGNABLE —
      // add "cat-grocery" alongside the base "cat-rent" so this test still exercises alias
      // resolution, not the (unrelated) unassignable-category post-step.
      categories: [
        ...makeCategories(),
        {
          groupName: 'Everyday',
          groupId: 'grp-e',
          categories: [{ id: 'cat-grocery', name: 'Groceries', fullName: 'Everyday / Groceries' }],
        },
      ],
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'בי דראגסטורס סניף אשדוד' })],
      }),
      payeeCategoryMap: pcm,
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס סניף אשדוד': 'BE' } }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('BE');
    expect(c.categoryId).toBe('cat-grocery');
    expect(c.categoryName).toBe('Groceries');
    expect(c.categorySuggestion).toMatchObject({ source: 'payee_history', confidence: 'high' });
    expect(c.categorySuggestion?.reason).toContain('Learned alias');
  });

  it('alias target with no history → payee set, category null', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'Some Shop XYZ' })] }),
      payeeAliases: buildAliasLookup({ aliases: { 'Some Shop XYZ': 'Brand New Payee' } }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('Brand New Payee');
    expect(c.payeeAutoResolved).toBe(true);
    expect(c.categoryId).toBeNull();
    expect(c.categoryName).toBeNull();
    expect(c.categorySuggestion).toBeNull();
  });

  it('applies aliases to pending-update rows too', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          {
            provider: makeTx({ description: 'בי דראגסטורס אשדוד' }),
            ynab: makeYnabTx({ id: 'y1' }),
          },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס אשדוד': 'BE' } }),
    });
    const u = session.pendingUpdates[0]!;
    expect(u.payeeName).toBe('BE');
  });

  it('omitting (or empty) payeeAliases leaves resolution unchanged (backward compatible)', () => {
    const without = createSyncSession(makeBaseParams()).newTransactions[0]!;
    const withEmpty = createSyncSession({
      ...makeBaseParams(),
      payeeAliases: new Map(),
    }).newTransactions[0]!;
    // Known payee "Test Store" resolves identically with no aliases vs an empty map.
    expect(without.payeeName).toBe('Test Store');
    expect(withEmpty.payeeName).toBe('Test Store');
    expect(withEmpty.categoryId).toBe(without.categoryId);
    expect(withEmpty.categorySuggestion).toEqual(without.categorySuggestion);
  });
});

// --- standalone PR2: provider-rule directives applied BEFORE alias/history ---

describe('createSyncSession — provider-rule directives (standalone PR2)', () => {
  const transferDirective: ResolvedRowDirective = {
    kind: 'transfer',
    transferPayeeId: 'tp-max',
    transferAccountId: 'acct-max',
    transferAccountName: 'Max - 7101',
  };

  it('transfer directive PRE-MARKS the row: transfer fields set, no category, approvable-but-unapproved', () => {
    const tx = makeTx({ description: 'העברה למקס איט' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      // alias for the SAME description — must NOT apply (alias/history skipped on transfers)
      payeeAliases: buildAliasLookup({ aliases: { 'העברה למקס איט': 'ShouldNotApply' } }),
      directives: new Map([[tx, transferDirective]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.transferPayeeId).toBe('tp-max');
    expect(row.transferAccountId).toBe('acct-max');
    expect(row.transferAccountName).toBe('Max - 7101');
    expect(row.categoryId).toBeNull();
    expect(row.categoryName).toBeNull();
    expect(row.categorySuggestion).toBeNull();
    // The YNAB-style transfer label, byte-identical with what the manual picker writes
    // (payee-autocomplete's account pick) — review shows what YNAB will show. The alias
    // for the raw description must still NOT apply (alias/history skipped on transfers).
    expect(row.payeeName).toBe('Transfer : Max - 7101');
    expect(row.payeeSource).toBeUndefined(); // provenance marker is payee-directive-only
    // review-first: approvable (transfer stands in for a category) but NOT approved
    expect(rowIsApprovable(row)).toBe(true);
    expect(row.reviewStatus).toBe('pending');
  });

  it('payee directive overrides the name, then the alias store applies to the NEW name', () => {
    const tx = makeTx({ description: 'העברה בנקאית כללית' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      // alias keyed on the OVERRIDDEN name, not the raw description — proves order
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס': 'BE' } }),
      directives: new Map([[tx, { kind: 'payee', payee: 'בי דראגסטורס' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('BE'); // rule payee → alias mapped it further
    expect(row.payeeAutoResolved).toBe(true);
    // provenance: the raw description is GENERIC — marks the row so the import
    // route's alias capture never learns description→payee from it
    expect(row.payeeSource).toBe('rule');
  });

  it('payee directive derives the category from the overridden name’s history + applies its memo', () => {
    const tx = makeTx({
      description: 'העברה בבנקאות בערוץ ישיר',
      memo: 'לטובת: Test Store. עבור: שכר דירה.',
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      // makeBaseParams' map: 'test store' → cat-rent
      directives: new Map([[tx, { kind: 'payee', payee: 'Test Store', memo: 'שכר דירה' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('Test Store');
    expect(row.categoryId).toBe('cat-rent'); // from the NEW name's history
    expect(row.memo).toBe('שכר דירה'); // directive memo (the עבור purpose) wins
    expect(row.payeeAutoResolved).toBe(true); // the rule replaced the raw description
  });

  it('category directive resolves the name emoji/whitespace-tolerantly as a source:"rule" suggestion', () => {
    const categories: SyncSessionCategory[] = [
      {
        groupName: 'Everyday',
        groupId: 'grp-e',
        categories: [{ id: 'cat-groc', name: '🍎 Groceries', fullName: 'Everyday / 🍎 Groceries' }],
      },
    ];
    const tx = makeTx({ description: 'Unknown Deduction' });
    const session = createSyncSession({
      ...makeBaseParams(),
      categories,
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'category', categoryName: 'Groceries' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-groc');
    expect(row.categoryName).toBe('🍎 Groceries'); // the real YNAB name, not the rule's spelling
    expect(row.categorySuggestion).toEqual({
      categoryId: 'cat-groc',
      categoryName: '🍎 Groceries',
      source: 'rule',
      ruleKind: 'provider',
      confidence: 'medium',
      reason: 'Provider rule: category "Groceries"',
    });
    expect(row.payeeName).toBe('Unknown Deduction'); // payee resolution ran normally
  });

  it('unresolvable category name falls through to the normal resolution (never guesses an id)', () => {
    const tx = makeTx({ description: 'Test Store' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'category', categoryName: 'No Such Category' }]]),
    });
    const row = session.newTransactions[0]!;
    // history for "Test Store" applied instead of the unresolvable rule category
    expect(row.categoryId).toBe('cat-rent');
    expect(row.categorySuggestion).toMatchObject({ source: 'payee_history' });
  });

  it('an AMBIGUOUS category name (≥2 distinct ids share the normal form) falls through — never guesses', () => {
    // "🍎 Groceries" and a bare "Groceries" both normalize to "groceries". Includes the base
    // "cat-rent" too (it must stay ASSIGNABLE for "Test Store"'s history-resolved
    // category to survive the unassignable-category post-step — this test is about the
    // ambiguous-name fallback, not that post-step).
    const categories: SyncSessionCategory[] = [
      ...makeCategories(),
      {
        groupName: 'Everyday',
        groupId: 'grp-e',
        categories: [{ id: 'cat-a', name: '🍎 Groceries', fullName: 'Everyday / 🍎 Groceries' }],
      },
      {
        groupName: 'Legacy',
        groupId: 'grp-l',
        categories: [{ id: 'cat-b', name: 'Groceries', fullName: 'Legacy / Groceries' }],
      },
    ];
    const tx = makeTx({ description: 'Test Store' });
    const session = createSyncSession({
      ...makeBaseParams(),
      categories,
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'category', categoryName: 'Groceries' }]]),
    });
    const row = session.newTransactions[0]!;
    // neither cat-a nor cat-b picked by iteration order — normal resolution instead
    expect(row.categoryId).toBe('cat-rent');
    expect(row.categorySuggestion).toMatchObject({ source: 'payee_history' });
  });

  it('regular directive with a memo overrides the provider memo, resolution unchanged', () => {
    const tx = makeTx({ memo: 'עבור: אימונים חודש מאי.' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'regular', memo: 'אימונים חודש מאי' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.memo).toBe('אימונים חודש מאי'); // extracted purpose, not the raw memo
    expect(row.payeeName).toBe('Test Store'); // normal resolution untouched
    expect(row.categoryId).toBe('cat-rent');
  });

  it('M6: a row missing from the directives Map throws rather than silently defaulting (identity-keyed, not positional)', () => {
    const txA = makeTx({ identifier: 'tx-a' });
    const txB = makeTx({ identifier: 'tx-b', description: 'Other Shop' });
    expect(() =>
      createSyncSession({
        ...makeBaseParams(),
        matchResult: makeMatchResult({
          newTransactions: [txA, txB],
          stats: { total: 2, new: 2, matched: 0, pending: 0 },
        }),
        // txB is deliberately absent — a partial Map must fail loud, not silently
        // treat the miss as `regular` (the exact misalignment class).
        directives: new Map([[txA, transferDirective]]),
      })
    ).toThrow(/directive lookup missed/);
  });

  it('a stray skip directive is ignored defensively (treated as regular, row kept)', () => {
    // run-account-sync partitions skips out before createSyncSession — but if one
    // ever leaks through, the row must land in review, not vanish.
    const baseParams = makeBaseParams();
    const tx = baseParams.matchResult.newTransactions[0]!;
    const session = createSyncSession({
      ...baseParams,
      directives: new Map([[tx, { kind: 'skip', reason: 'should not apply here' }]]),
    });
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]!.payeeName).toBe('Test Store');
  });

  it('pending rows take the same directives: transfer fields on a pending update', () => {
    const providerTx = makeTx({ description: 'העברה למקס איט' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [{ provider: providerTx, ynab: makeYnabTx({ id: 'y1' }) }],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      directives: new Map([[providerTx, transferDirective]]),
    });
    const upd = session.pendingUpdates[0]!;
    expect(upd.transferPayeeId).toBe('tp-max');
    expect(upd.transferAccountId).toBe('acct-max');
    expect(upd.transferAccountName).toBe('Max - 7101');
    expect(upd.categoryId).toBeNull();
    expect(upd.reviewStatus).toBe('pending');
    expect(rowIsApprovable(upd)).toBe(true);
  });

  it('pending rows take payee + memo directives (hapoalim pending-parity)', () => {
    const providerTx = makeTx({
      description: 'העברה בערוץ ישיר',
      memo: 'לטובת: Test Store. עבור: שכירות.',
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [{ provider: providerTx, ynab: makeYnabTx({ id: 'y1' }) }],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      directives: new Map([[providerTx, { kind: 'payee', payee: 'Test Store', memo: 'שכירות' }]]),
    });
    const upd = session.pendingUpdates[0]!;
    expect(upd.payeeName).toBe('Test Store');
    expect(upd.categoryId).toBe('cat-rent');
    expect(upd.memo).toBe('שכירות');
    expect(upd.payeeSource).toBe('rule'); // pending rows carry the capture-exclusion marker too
  });

  describe('pending-row memo: the YNAB memo wins, the bank memo is kept as a hint', () => {
    const pendingSession = (ynabMemo: string | null, directiveMemo?: string) => {
      const providerTx = makeTx({ memo: 'עבור: ילארשי' });
      return createSyncSession({
        ...makeBaseParams(),
        matchResult: makeMatchResult({
          newTransactions: [],
          pendingMatches: [
            { provider: providerTx, ynab: makeYnabTx({ id: 'y1', memo: ynabMemo }) },
          ],
          stats: { total: 1, new: 0, matched: 0, pending: 1 },
        }),
        ...(directiveMemo
          ? {
              directives: new Map([
                [providerTx, { kind: 'regular' as const, memo: directiveMemo }],
              ]),
            }
          : {}),
      }).pendingUpdates[0]!;
    };

    it('starts from the YNAB memo when there is one, keeping the bank memo as bankMemo', () => {
      const upd = pendingSession('תשלום רבעון א׳');
      expect(upd.memo).toBe('תשלום רבעון א׳');
      expect(upd.bankMemo).toBe('עבור: ילארשי');
    });

    it('starts from the bank memo when YNAB has none (blank counts as none)', () => {
      expect(pendingSession(null).memo).toBe('עבור: ילארשי');
      expect(pendingSession('   ').memo).toBe('עבור: ילארשי');
    });

    it('a directive memo is the bank-side memo', () => {
      expect(pendingSession(null, 'שכירות').memo).toBe('שכירות');
      const upd = pendingSession('my note', 'שכירות');
      expect(upd.memo).toBe('my note');
      expect(upd.bankMemo).toBe('שכירות');
    });
  });

  it('omitting directives is snapshot-identical to a Map explicitly keying every row `regular` (no partial-Map fallback — a Map, once given, must key every row)', () => {
    const twoRows = (): [ProviderTransaction, ProviderTransaction] => [
      makeTx(),
      makeTx({ identifier: 'tx-2', description: 'Other Shop' }),
    ];

    const [t1, t2] = twoRows();
    const withoutRows = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [t1, t2],
        stats: { total: 2, new: 2, matched: 0, pending: 0 },
      }),
    }).newTransactions;

    const [t3, t4] = twoRows();
    const withRegularRows = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [t3, t4],
        stats: { total: 2, new: 2, matched: 0, pending: 0 },
      }),
      directives: new Map([
        [t3, { kind: 'regular' }],
        [t4, { kind: 'regular' }],
      ]),
    }).newTransactions;

    expect(withRegularRows).toEqual(withoutRows);
    // non-payee-directive rows never even carry the payeeSource KEY (JSON stays minimal)
    for (const row of [...withoutRows, ...withRegularRows]) {
      expect('payeeSource' in row).toBe(false);
    }
  });
});

describe('createSyncSession — income-only categories never land on an expense', () => {
  const RTA = 'Inflow: Ready to Assign';

  /** "bit": mostly incoming (Ready to Assign), but it pays out too. */
  function bitMap(overrides: Partial<PayeeCategoryMapping> = {}) {
    const map = new Map<string, PayeeCategoryMapping>();
    map.set('bit', {
      payeeName: 'bit',
      originalPayeeName: 'bit',
      categoryId: 'cat-rta',
      categoryName: RTA,
      count: 26,
      outflow: { categoryId: 'cat-rent', categoryName: 'Rent', count: 4 },
      inflow: { categoryId: 'cat-rta', categoryName: RTA, count: 26 },
      ...overrides,
    });
    return map;
  }

  function categoriesWithRta(): SyncSessionCategory[] {
    return [
      ...makeCategories(),
      {
        groupName: 'Internal Master Category',
        groupId: 'grp-internal',
        categories: [{ id: 'cat-rta', name: RTA, fullName: `Internal Master Category / ${RTA}` }],
      },
    ];
  }

  function rowFor(
    amount: number,
    params: Partial<CreateSyncSessionParams> = {},
    directive?: ResolvedRowDirective
  ) {
    const tx = makeTx({ amount, description: 'bit', identifier: 'bit-1' });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      payeeCategoryMap: bitMap(),
      existingPayees: ['bit'],
      ...params,
      ...(directive ? { directives: new Map([[tx, directive]]) } : {}),
    });
    return session.newTransactions[0]!;
  }

  it("gives an outflow row the payee's expense-side category, not Ready to Assign", () => {
    const row = rowFor(-120);

    expect(row.categoryId).toBe('cat-rent');
    expect(row.categoryName).toBe('Rent');
    expect(row.categorySuggestion?.reason).toBe('Previously used 4 time(s) for "bit" on expenses');
  });

  it('still gives an inflow row Ready to Assign', () => {
    // categories must include the RTA group here (unlike the outflow test above): the
    // unassignable-category post-step (composed into resolvePayeeAndCategory alongside this
    // income-only policy) now checks the resolved categoryId against the session's OWN
    // assignable snapshot, and a real snapshot always includes RTA (`mapCategories` only drops
    // `Uncategorized`/`Deferred Income SubCategory`, never RTA — see ynab-map.ts). Omitting it
    // here would make the post-step wrongly treat RTA as unassignable and clear it to null.
    const row = rowFor(3000, { categories: categoriesWithRta() });

    expect(row.categoryId).toBe('cat-rta');
    expect(row.categorySuggestion?.reason).toBe('Previously used 26 time(s) for "bit" on income');
  });

  it('leaves an outflow row uncategorized when the payee has only income history', () => {
    // The real "ישראכרט" case: 4 credits in YNAB, no expense side at all.
    const row = rowFor(-1873.64, { payeeCategoryMap: bitMap({ outflow: null }) });

    expect(row.categoryId).toBeNull();
    expect(row.categoryName).toBeNull();
    expect(row.categorySuggestion).toBeNull();
    // The payee name still resolves — only the category is withheld.
    expect(row.payeeName).toBe('bit');
    expect(rowIsApprovable(row)).toBe(false);
  });

  it('withholds it on the ALIAS branch too', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [
          makeTx({ amount: -1873.64, description: 'העברת bit', identifier: 'a-1' }),
        ],
      }),
      payeeCategoryMap: bitMap({ outflow: null }),
      existingPayees: ['bit'],
      payeeAliases: buildAliasLookup({ aliases: { 'העברת bit': 'bit' } }),
    });
    const row = session.newTransactions[0]!;

    expect(row.payeeName).toBe('bit'); // the alias still applies
    expect(row.categoryId).toBeNull();
    expect(row.categorySuggestion).toBeNull();
  });

  it('withholds it on the SUBSTRING branch too', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        // Description contains the known payee "bit" → substring tier.
        newTransactions: [
          makeTx({ amount: -1873.64, description: 'bit tel aviv', identifier: 's-1' }),
        ],
      }),
      payeeCategoryMap: bitMap({ outflow: null }),
      existingPayees: ['bit'],
    });
    const row = session.newTransactions[0]!;

    expect(row.payeeName).toBe('bit'); // clean name kept
    expect(row.categoryId).toBeNull();
    expect(row.categorySuggestion).toBeNull();
  });

  it('ignores a provider RULE that names an income-only category for an expense', () => {
    const row = rowFor(
      -120,
      { categories: categoriesWithRta() },
      { kind: 'category', categoryName: RTA }
    );

    // Falls through to normal resolution instead of applying the rule.
    expect(row.categoryId).toBe('cat-rent');
    expect(row.categorySuggestion?.source).toBe('payee_history');
  });

  it('applies a provider rule naming an income-only category to an INFLOW row', () => {
    const row = rowFor(
      3000,
      { categories: categoriesWithRta() },
      { kind: 'category', categoryName: RTA }
    );

    expect(row.categoryId).toBe('cat-rta');
    expect(row.categorySuggestion?.source).toBe('rule');
  });

  it('applies to pending updates as well as new rows', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          {
            provider: makeTx({ amount: -120, description: 'bit', identifier: 'bit-2' }),
            ynab: makeYnabTx({ payee_name: 'bit', cleared: 'uncleared' }),
          },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      payeeCategoryMap: bitMap({ outflow: null }),
      existingPayees: ['bit'],
    });

    expect(session.pendingUpdates[0]!.categoryId).toBeNull();
  });
});

// --- category-convention rules (standalone PR3) ---

describe('createSyncSession — category-convention rules (standalone PR3)', () => {
  // Snapshot with the convention targets PLUS makeCategories()'s cat-rent.
  const convCategories = (): SyncSessionCategory[] => [
    ...makeCategories(),
    {
      groupName: 'Variable Expenses',
      groupId: 'grp-var',
      categories: [
        {
          id: 'cat-dining',
          name: 'Going out/Dining Out',
          fullName: 'Variable Expenses / Going out/Dining Out',
        },
        { id: 'cat-groc', name: '🍎 Groceries', fullName: 'Variable Expenses / 🍎 Groceries' },
      ],
    },
  ];

  const convRules: CategoryRules = {
    rules: [
      { pattern: 'רולדין', categoryName: 'Going out/Dining Out' },
      { pattern: 'Test', categoryName: '🍎 Groceries' },
      { pattern: 'drugstore', categoryName: '🍎 Groceries' },
    ],
  };

  const convParams = () => ({
    ...makeBaseParams(),
    categories: convCategories(),
    categoryRules: convRules,
  });

  it('fills a source:"rule"/medium suggestion when alias/history left the category null', () => {
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'רולדין תל אביב' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-dining');
    expect(row.categoryName).toBe('Going out/Dining Out');
    expect(row.categorySuggestion).toEqual({
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      source: 'rule',
      confidence: 'medium',
      reason: 'Category rule: "רולדין" → "Going out/Dining Out"',
    });
    // payee resolution itself is untouched — the rule only fills the category
    expect(row.payeeName).toBe('רולדין תל אביב');
    expect(row.payeeAutoResolved).toBe(false);
  });

  it('a rule naming an income-only category never fills an EXPENSE (sign policy) but fills income', () => {
    const rtaCategories: SyncSessionCategory[] = [
      ...convCategories(),
      {
        groupName: 'Internal Master Category',
        groupId: 'grp-internal',
        categories: [
          {
            id: 'cat-rta',
            name: 'Inflow: Ready to Assign',
            fullName: 'Internal Master Category / Inflow: Ready to Assign',
          },
        ],
      },
    ];
    const rtaRules: CategoryRules = {
      rules: [{ pattern: 'bit העברת', categoryName: 'Inflow: Ready to Assign' }],
    };
    const rowFor = (amount: number) => {
      const session = createSyncSession({
        ...convParams(),
        categories: rtaCategories,
        categoryRules: rtaRules,
        matchResult: makeMatchResult({
          newTransactions: [makeTx({ description: 'bit העברת כסף', amount })],
        }),
      });
      return session.newTransactions[0]!;
    };

    // Expense: the rule matches but categoryAllowedForAmount refuses income-only on an outflow.
    const expense = rowFor(-120);
    expect(expense.categoryId).toBeNull();
    expect(expense.categorySuggestion).toBeNull();

    // Income: the same rule is allowed to fill Ready to Assign.
    const income = rowFor(120);
    expect(income.categoryId).toBe('cat-rta');
    expect(income.categorySuggestion?.source).toBe('rule');
  });

  it('an alias WITH history beats the rule (alias → payee_history, not the rule category)', () => {
    const session = createSyncSession({
      ...convParams(),
      // alias maps the description to Test Store, whose history is cat-rent
      payeeAliases: buildAliasLookup({ aliases: { 'רולדין ירושלים': 'Test Store' } }),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'רולדין ירושלים' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('Test Store');
    expect(row.categoryId).toBe('cat-rent'); // NOT cat-dining from the רולדין rule
    expect(row.categorySuggestion).toMatchObject({ source: 'payee_history', confidence: 'high' });
  });

  it('exact payee history beats the rule', () => {
    const session = createSyncSession({
      ...convParams(),
      // description "Test Store" has exact history (cat-rent) AND matches the "Test" rule
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'Test Store' })] }),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-rent'); // NOT cat-groc from the rule
    expect(row.categorySuggestion).toMatchObject({ source: 'payee_history', confidence: 'high' });
  });

  it('a substring payee match with history beats the rule', () => {
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        // substring-matches existing payee "Test Store" (history cat-rent) and the "Test" rule
        newTransactions: [makeTx({ description: 'Test Store Branch 42' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('Test Store');
    expect(row.categoryId).toBe('cat-rent');
    expect(row.categorySuggestion).toMatchObject({ source: 'payee_history' });
    expect(row.categorySuggestion?.reason).toContain('substring');
  });

  it('matches the RESOLVED payee name (post-alias), not just the raw description', () => {
    const session = createSyncSession({
      ...convParams(),
      // alias renames the Hebrew description to "BE Drugstore" (no history for it);
      // only the RESOLVED name matches the "drugstore" rule (case-insensitively)
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס': 'BE Drugstore' } }),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'בי דראגסטורס' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('BE Drugstore');
    expect(row.categoryId).toBe('cat-groc');
    expect(row.categorySuggestion).toMatchObject({ source: 'rule', confidence: 'medium' });
  });

  it("no rule matches → today's raw fallback unchanged (null category, null suggestion)", () => {
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'מסתורין בע"מ' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('מסתורין בע"מ');
    expect(row.payeeAutoResolved).toBe(false);
    expect(row.categoryId).toBeNull();
    expect(row.categorySuggestion).toBeNull();
  });

  it('an unresolvable/ambiguous rule category produces NO suggestion (never guesses)', () => {
    const session = createSyncSession({
      ...convParams(),
      categoryRules: { rules: [{ pattern: 'רולדין', categoryName: 'No Such Category' }] },
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'רולדין תל אביב' })],
      }),
    });
    expect(session.newTransactions[0]!.categoryId).toBeNull();
    expect(session.newTransactions[0]!.categorySuggestion).toBeNull();
  });

  it('a transfer directive still takes NO category, even when a rule matches the row', () => {
    const tx = makeTx({ description: 'רולדין תל אביב' });
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([
        [
          tx,
          {
            kind: 'transfer',
            transferPayeeId: 'tp-x',
            transferAccountId: 'acct-x',
            transferAccountName: 'X',
          },
        ],
      ]),
    });
    const row = session.newTransactions[0]!;
    expect(row.transferPayeeId).toBe('tp-x');
    expect(row.categoryId).toBeNull();
    expect(row.categorySuggestion).toBeNull();
  });

  it('a provider-rule category DIRECTIVE wins over the convention rule', () => {
    const tx = makeTx({ description: 'רולדין תל אביב' });
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'category', categoryName: 'Rent' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-rent'); // directive, NOT the רולדין convention
    expect(row.categorySuggestion).toMatchObject({
      source: 'rule',
      reason: 'Provider rule: category "Rent"',
    });
  });

  it('pending updates get the same fallback', () => {
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          { provider: makeTx({ description: 'רולדין תל אביב' }), ynab: makeYnabTx({ id: 'y1' }) },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
    });
    const upd = session.pendingUpdates[0]!;
    expect(upd.categoryId).toBe('cat-dining');
    expect(upd.categorySuggestion).toMatchObject({ source: 'rule', confidence: 'medium' });
  });

  it('payee DIRECTIVE + convention rule compose: renamed payee gets the convention category', () => {
    // generic bank description — the provider rule renames it to the real payee
    const tx = makeTx({ description: 'העברה בערוץ ישיר' });
    const session = createSyncSession({
      ...convParams(),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'payee', payee: 'רולדין' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.payeeName).toBe('רולדין');
    expect(row.payeeSource).toBe('rule'); // alias-capture exclusion (payee from a provider rule)
    // the convention rule matched the DIRECTIVE-substituted payee (רולדין has no history)
    expect(row.categoryId).toBe('cat-dining');
    expect(row.categorySuggestion).toMatchObject({ source: 'rule', confidence: 'medium' });
    // both suggestions share source 'rule'; the reason PREFIX tells them apart in review
    expect(row.categorySuggestion?.reason).toMatch(/^Category rule: /);
    // (a provider-rule category directive would instead say "Provider rule: …" — see above)
  });

  it('absent categoryRules (and empty rules) → output identical to before (regression guard)', () => {
    const unknownRow = () =>
      makeMatchResult({
        newTransactions: [makeTx({ description: 'רולדין תל אביב' })],
      });
    const strip = (s: ReturnType<typeof createSyncSession>) => ({
      ...s,
      id: 'X',
      createdAt: 'X',
    });
    const withoutParam = createSyncSession({
      ...makeBaseParams(),
      categories: convCategories(),
      matchResult: unknownRow(),
    });
    const withEmptyRules = createSyncSession({
      ...makeBaseParams(),
      categories: convCategories(),
      matchResult: unknownRow(),
      categoryRules: { rules: [] },
    });
    // rules absent/empty → the row stays uncategorized exactly as pre-PR3
    expect(withoutParam.newTransactions[0]!.categoryId).toBeNull();
    expect(withoutParam.newTransactions[0]!.categorySuggestion).toBeNull();
    expect(strip(withEmptyRules)).toEqual(strip(withoutParam));
  });
});

// --- Stop pre-filling YNAB's unassignable "Split" pseudo-category id ---
//
// The bug: `buildPayeeCategoryMap` learns YNAB's "Split" pseudo-category from history like a
// real category, and `resolvePayeeAndCategory` used to pre-fill that bogus id onto review rows.
// The FIX is a post-step applied AFTER the existing four-branch resolution (alias → exact
// history → substring payee → raw description) — never a change to that order. The trigger is
// "the RESOLVED category is unassignable", never "this payee has split history" — see the
// 'keeps a real category for a payee that also has split history' test below.
describe('createSyncSession — unassignable category post-step', () => {
  it('clears an unassignable resolved category and offers a split suggestion', () => {
    const shape = makeSplitShape();
    const session = createSyncSession({
      ...makeBaseParams(),
      payeeCategoryMap: makeUnassignablePayeeCategoryMap(),
      splitShapes: new Map([['comms co', shape]]),
      matchResult: makeMatchResult({
        // -187.36 currency units → -187360 milliunits; the shape's own baseline total is
        // -191330 (a realistic "the phone line got cheaper this month" drift).
        newTransactions: [makeTx({ description: 'Comms Co', amount: -187.36 })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBeNull();
    expect(row.categoryName).toBeNull();
    expect(row.categorySuggestion).toBeNull();
    expect(row.splitSuggestion).toEqual(buildSplitSuggestion(shape, -187360));
    // payee resolution itself is untouched by the post-step
    expect(row.payeeName).toBe('Comms Co');
  });

  it('leaves an assignable resolved category untouched', () => {
    const session = createSyncSession(makeBaseParams());
    const candidate = session.newTransactions[0]!;
    expect(candidate.categoryId).toBe('cat-rent');
    expect(candidate.categoryName).toBe('Rent');
    expect(candidate.categorySuggestion).toMatchObject({ source: 'payee_history' });
    expect(candidate.splitSuggestion ?? null).toBeNull();
  });

  it('does nothing when the category snapshot is empty', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      categories: [], // empty snapshot → assignableCategoryIds is empty → no-op doctrine
      payeeCategoryMap: makeUnassignablePayeeCategoryMap(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'Comms Co' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-split');
    expect(row.categoryName).toBe('Split');
    expect(row.splitSuggestion ?? null).toBeNull();
  });

  it('clears the category even when no split shape is known', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      payeeCategoryMap: makeUnassignablePayeeCategoryMap(),
      // no splitShapes passed at all — nothing to pre-fill from
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'Comms Co' })],
      }),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBeNull();
    expect(row.categoryName).toBeNull();
    expect(row.categorySuggestion).toBeNull();
    expect(row.splitSuggestion).toBeNull();
  });

  it('keeps a real category for a payee that also has split history', () => {
    // "Test Store" resolves to the real, ASSIGNABLE cat-rent (via makeBaseParams' history) —
    // even though a split shape also happens to exist for the same payee. The trigger is
    // unassignability, not "this payee split once" — a payee categorized 17 times and split
    // once keeps its real, modal category.
    const session = createSyncSession({
      ...makeBaseParams(),
      splitShapes: new Map([['test store', makeSplitShape({ payeeName: 'test store' })]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-rent');
    expect(row.categoryName).toBe('Rent');
    expect(row.splitSuggestion ?? null).toBeNull();
  });

  it('lets an explicit provider rule category override a split suggestion', () => {
    const groceriesCategories: SyncSessionCategory[] = [
      ...makeCategories(),
      {
        groupName: 'Everyday',
        groupId: 'grp-e',
        categories: [{ id: 'cat-groc', name: 'Groceries', fullName: 'Everyday / Groceries' }],
      },
    ];
    const shape = makeSplitShape();
    const tx = makeTx({ description: 'Comms Co' });
    const session = createSyncSession({
      ...makeBaseParams(),
      categories: groceriesCategories,
      payeeCategoryMap: makeUnassignablePayeeCategoryMap(),
      splitShapes: new Map([['comms co', shape]]),
      matchResult: makeMatchResult({
        newTransactions: [tx],
      }),
      directives: new Map([[tx, { kind: 'category', categoryName: 'Groceries' }]]),
    });
    const row = session.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-groc');
    expect(row.categoryName).toBe('Groceries');
    expect(row.categorySuggestion).toMatchObject({ source: 'rule' });
    expect(row.splitSuggestion ?? null).toBeNull();
  });

  it('marks an already-split pending row categoryLocked with no category', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          {
            provider: makeTx({ description: 'Test Store' }),
            ynab: makeYnabTx({ id: 'y1', subtransactions: makeSubtransactions() }),
          },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
    });
    const upd = session.pendingUpdates[0]!;
    expect(upd.categoryLocked).toBe(true);
    expect(upd.categoryId).toBeNull();
    expect(upd.categoryName).toBeNull();
    expect(upd.categorySuggestion).toBeNull();
    expect(upd.splitSuggestion ?? null).toBeNull();
  });

  it('still resolves the payee name on a locked row', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          {
            provider: makeTx({ description: 'בי דראגסטורס אשדוד' }),
            ynab: makeYnabTx({ id: 'y1', subtransactions: makeSubtransactions() }),
          },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      payeeAliases: buildAliasLookup({ aliases: { 'בי דראגסטורס אשדוד': 'BE' } }),
    });
    const upd = session.pendingUpdates[0]!;
    expect(upd.payeeName).toBe('BE'); // the payee half still ran despite the lock
    expect(upd.categoryLocked).toBe(true);
    expect(upd.categoryId).toBeNull();
  });

  it('does not mark a normal pending row categoryLocked', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [{ provider: makeTx(), ynab: makeYnabTx({ id: 'y1' }) }],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
    });
    const upd = session.pendingUpdates[0]!;
    expect('categoryLocked' in upd).toBe(false); // key absent, not `false` (exactOptionalPropertyTypes)
    expect(upd.categoryId).toBe('cat-rent'); // normal resolution untouched
  });

  it("omitting splitShapes reproduces today's rows exactly", () => {
    // Optional-param guard: a caller with no history to mine omits `splitShapes` entirely —
    // this proves that is indistinguishable from passing an explicitly empty Map, so the
    // parameter can never change behavior on its own.
    const withParam = createSyncSession({ ...makeBaseParams(), splitShapes: new Map() });
    const withoutParam = createSyncSession(makeBaseParams());
    expect(withParam.newTransactions).toEqual(withoutParam.newTransactions);
    expect(withParam.pendingUpdates).toEqual(withoutParam.pendingUpdates);
    expect(withParam.splitShapes).toEqual(withoutParam.splitShapes);
  });
});

// --- A transfer label ("Transfer : <Account>") must never resolve as a payee, at any
// of resolveFromAliasAndHistory's three tiers. Each tier can emit one by a DIFFERENT route —
// see the fixtures below for which route each case exercises. ---

describe('createSyncSession — transfer-lookalike payees never resolve', () => {
  it('tier 0: a poisoned learned alias targeting a transfer label is skipped entirely (falls through)', () => {
    // The alias TARGET (not its category mapping) is the poisoned value — this is the case a
    // guard on the category mapping alone would miss, since there's no history for the target.
    // Built as a raw Map (NOT via buildAliasLookup): `isMeaningfulAlias` already refuses to
    // serve a transfer-label target from the on-disk store, so routing through it here would
    // never reach session-writer's own tier-0 branch at all — this must poison exactly what
    // `resolveFromAliasAndHistory` is handed, to prove ITS guard (not the store's) is what runs.
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'Poisoned Alias Desc' })],
      }),
      payeeAliases: new Map([['poisoned alias desc', 'Transfer : Savings']]),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).not.toBe('Transfer : Savings');
    // Tier 0 skipped entirely → no other tier matches either → raw-description fallback.
    expect(c.payeeName).toBe('Poisoned Alias Desc');
    expect(c.payeeAutoResolved).toBe(false);
    expect(c.categoryId).toBeNull();
    expect(c.categorySuggestion).toBeNull();
  });

  it('tier 1: an exact-history mapping whose originalPayeeName is a transfer label is skipped entirely', () => {
    // originalPayeeName deliberately DIFFERS from the bank description — if it matched, tier 1
    // and the final raw-description fallback would produce the same payeeName and the assertion
    // would prove nothing. The consequences (not just payeeName) are what proves the guard ran.
    const pcm = makePayeeCategoryMap();
    pcm.set('bank transfer xyz', {
      payeeName: 'bank transfer xyz',
      originalPayeeName: 'Transfer : Savings',
      categoryId: 'cat-rent',
      categoryName: 'Rent',
      count: 5,
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'Bank Transfer XYZ' })],
      }),
      payeeCategoryMap: pcm,
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).not.toBe('Transfer : Savings');
    expect(c.categorySuggestion).toBeNull();
    expect(c.categoryId).toBeNull();
    expect(c.payeeAutoResolved).toBe(false);
  });

  it('tier 2: an existing YNAB payee that is itself a transfer label is skipped entirely (exact-match early return)', () => {
    // findMatchingPayee's exact-match branch returns immediately on a normalized match — this
    // description normalizes exactly to the poisoned existing-payee name, so it would trigger
    // that early return before the guard.
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [makeTx({ description: 'TRANSFER : SAVINGS' })],
      }),
      existingPayees: ['Transfer : Savings'],
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).not.toBe('Transfer : Savings');
    // Tier 2 skipped entirely → raw-description fallback (original casing preserved).
    expect(c.payeeName).toBe('TRANSFER : SAVINGS');
    expect(c.payeeAutoResolved).toBe(false);
    expect(c.categoryId).toBeNull();
  });

  it('applies the same guard to pending-update rows (tier 0)', () => {
    // Raw Map, same reasoning as the tier-0 case above — buildAliasLookup would filter this
    // entry before it ever reached session-writer.
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [],
        pendingMatches: [
          {
            provider: makeTx({ description: 'Poisoned Alias Desc' }),
            ynab: makeYnabTx({ id: 'y1' }),
          },
        ],
        stats: { total: 1, new: 0, matched: 0, pending: 1 },
      }),
      payeeAliases: new Map([['poisoned alias desc', 'Transfer : Savings']]),
    });
    const u = session.pendingUpdates[0]!;
    expect(u.payeeName).not.toBe('Transfer : Savings');
    expect(u.payeeName).toBe('Poisoned Alias Desc');
  });

  // --- positive controls: prove the guard doesn't break ordinary resolution ---

  it('positive control: an ordinary learned alias still resolves', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'Some Shop XYZ' })] }),
      payeeAliases: buildAliasLookup({ aliases: { 'Some Shop XYZ': 'Brand New Payee' } }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('Brand New Payee');
  });

  it('positive control: an ordinary exact-history match still resolves with its payee_history suggestion', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'Test Store' })] }),
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('Test Store');
    expect(c.categoryId).toBe('cat-rent');
    expect(c.categorySuggestion).toMatchObject({ source: 'payee_history', confidence: 'high' });
  });

  it('positive control: a payee literally named "Transferwise" still resolves (anchored regex, not substring)', () => {
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({ newTransactions: [makeTx({ description: 'Transferwise' })] }),
      existingPayees: ['Transferwise'],
    });
    const c = session.newTransactions[0]!;
    expect(c.payeeName).toBe('Transferwise');
  });
});

describe('healLegacyPendingMemos — sessions written before bankMemo existed', () => {
  const legacy = (over: Partial<SyncSessionPendingUpdate>): SyncSessionPendingUpdate => {
    const row = pendingRow({
      provider: { ...pendingRow().provider, memo: 'bank' },
      ynabTransaction: { ...pendingRow().ynabTransaction, memo: 'my note' },
      ...over,
    });
    delete row.bankMemo;
    return row;
  };

  it('an empty legacy memo takes the YNAB memo; the raw bank memo becomes bankMemo', () => {
    const s = session({ pendingUpdates: [legacy({ memo: null })] });
    healLegacyPendingMemos(s);
    expect(s.pendingUpdates[0]).toMatchObject({ memo: 'my note', bankMemo: 'bank' });
  });

  it('a bank-seeded legacy memo gives way to the YNAB memo (it would overwrite the note)', () => {
    const s = session({ pendingUpdates: [legacy({ memo: 'bank' })] });
    healLegacyPendingMemos(s);
    expect(s.pendingUpdates[0]).toMatchObject({ memo: 'my note', bankMemo: 'bank' });
  });

  it('a legacy memo that is not the raw bank text (a rule memo, or an edit) stays one click away as bankMemo', () => {
    const s = session({ pendingUpdates: [legacy({ memo: 'שכירות' })] });
    healLegacyPendingMemos(s);
    expect(s.pendingUpdates[0]).toMatchObject({ memo: 'my note', bankMemo: 'שכירות' });
  });

  it('with no YNAB memo, a legacy memo is kept as is', () => {
    const s = session({
      pendingUpdates: [
        legacy({
          memo: 'שכירות',
          ynabTransaction: { ...pendingRow().ynabTransaction, memo: null },
        }),
      ],
    });
    healLegacyPendingMemos(s);
    expect(s.pendingUpdates[0]).toMatchObject({ memo: 'שכירות', bankMemo: 'שכירות' });
  });

  it('leaves imported rows and rows that already carry bankMemo alone', () => {
    const imported = legacy({ memo: null, reviewStatus: 'imported' });
    const current = pendingRow({ memo: null, bankMemo: null });
    const s = session({ pendingUpdates: [imported, current] });
    healLegacyPendingMemos(s);
    expect(s.pendingUpdates[0]).not.toHaveProperty('bankMemo');
    expect(s.pendingUpdates[0]?.memo).toBeNull();
    expect(s.pendingUpdates[1]).toMatchObject({ memo: null, bankMemo: null });
  });
});

describe('createSyncSession — ignored rows (Skip = Ignore, 2026-09-30)', () => {
  const fee = makeTx({ identifier: 'fee-1', amount: 0, description: 'דמי כרטיס' });
  const keep = makeTx({ identifier: 'keep-1', amount: -50, description: 'Test Store' });
  const pendingYnab = makeYnabTx({ id: 'ynab-p', amount: -30000 });
  const pendTx = makeTx({ identifier: 'pend-1', amount: -30, description: 'Pend' });
  const ignores = buildDecisionLookup({
    schemaVersion: DECISION_SCHEMA_VERSION,
    decisions: [],
    ignored: [
      {
        ynabAccountId: 'acc-123',
        providerKey: providerKey(fee),
        bankAmount: 0,
        at: '2026-09-30T00:00:00.000Z',
      },
      {
        ynabAccountId: 'acc-123',
        providerKey: providerKey(pendTx),
        bankAmount: -30000,
        ynabTransactionId: 'ynab-p',
        at: '2026-09-30T00:00:00.000Z',
      },
    ],
  });
  const build = (withIgnores: boolean) =>
    createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [fee, keep],
        pendingMatches: [{ provider: pendTx, ynab: pendingYnab }],
        stats: { total: 3, new: 2, matched: 0, pending: 1 },
      }),
      ...(withIgnores ? { ignores } : {}),
    });

  it('holds ignored rows out of review, fully built and restorable', () => {
    const session = build(true);
    expect(session.newTransactions.map((r) => r.provider.identifier)).toEqual(['keep-1']);
    expect(session.pendingUpdates).toEqual([]);
    expect(session.ignoredRows?.map((r) => [r.side, r.row.provider.identifier])).toEqual([
      ['new', 'fee-1'],
      ['pending', 'pend-1'],
    ]);
    // Built like any other row, with its own rowId — un-ignoring only moves it back.
    expect(session.ignoredRows?.[0]?.row.rowId).toBe('new-1');
    expect(session.ignoredRows?.[1]?.row).toMatchObject({ ynabTransaction: { id: 'ynab-p' } });
  });

  it('counts what review sees, plus the ignored total', () => {
    const session = build(true);
    expect(session.stats).toMatchObject({ new: 1, pendingMatches: 0, ignored: 2 });
  });

  it('is exactly the previous session when nothing is ignored', () => {
    const session = build(false);
    expect(session.newTransactions).toHaveLength(2);
    expect(session.pendingUpdates).toHaveLength(1);
    expect('ignoredRows' in session).toBe(false);
    expect('ignored' in session.stats).toBe(false);
  });

  it('carries the reason an ignore was recorded with onto its row, and none for a user Skip', () => {
    const withReason = buildDecisionLookup({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [],
      ignored: [
        {
          ynabAccountId: 'acc-123',
          providerKey: providerKey(fee),
          bankAmount: 0,
          reason: 'duplicate_import_id',
          at: '2026-09-30T00:00:00.000Z',
        },
        {
          ynabAccountId: 'acc-123',
          providerKey: providerKey(keep),
          bankAmount: -50000,
          at: '2026-09-30T00:00:00.000Z',
        },
      ],
    });
    const session = createSyncSession({
      ...makeBaseParams(),
      matchResult: makeMatchResult({
        newTransactions: [fee, keep],
        stats: { total: 2, new: 2, matched: 0, pending: 0 },
      }),
      ignores: withReason,
    });
    expect(session.ignoredRows?.map((r) => [r.row.provider.identifier, r.reason])).toEqual([
      ['fee-1', 'duplicate_import_id'],
      ['keep-1', undefined],
    ]);
    expect(session.ignoredRows?.[1]).not.toHaveProperty('reason');
  });
});

// --- The session file's schema version (DECISIONS #125) ---

describe('session schema version', () => {
  const raw = async (id: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(tmpDir, `${id}.json`), 'utf-8')) as Record<string, unknown>;

  /** A session file as written before versions existed: today's shape, no `schemaVersion`. */
  const legacy = (id: string): Record<string, unknown> => {
    const { schemaVersion: _version, ...rest } = session({ id });
    return rest;
  };

  it('is written on every session file, first, even for a session loaded without one', async () => {
    await writeSyncSession(createSyncSession(makeBaseParams()), tmpDir);
    const [file] = await readdir(tmpDir);
    const written = JSON.parse(await readFile(path.join(tmpDir, file!), 'utf-8')) as object;
    expect(Object.keys(written)[0]).toBe('schemaVersion');
    expect(written).toMatchObject({ schemaVersion: SESSION_SCHEMA_VERSION });

    await writeFile(path.join(tmpDir, 'old.json'), JSON.stringify(legacy('old')), 'utf-8');
    await writeSyncSession(await loadSyncSession('old', tmpDir), tmpDir);
    expect((await raw('old')).schemaVersion).toBe(SESSION_SCHEMA_VERSION);
  });

  it('reads a file with no version as version 1, today’s shape', async () => {
    expect(SESSION_SCHEMA_VERSION).toBe(1);
    await writeFile(path.join(tmpDir, 'old.json'), JSON.stringify(legacy('old')), 'utf-8');
    const loaded = await loadSyncSession('old', tmpDir);
    expect(loaded.id).toBe('old');
    expect(loaded.status).toBe('pending_review');
    expect((await listSyncSessions(tmpDir)).map((s) => s.id)).toEqual(['old']);
  });

  it('refuses a file from a newer version, and leaves it exactly as it was', async () => {
    const file = path.join(tmpDir, 'future.json');
    const text = JSON.stringify({ ...session({ id: 'future' }), schemaVersion: 2, newShape: [] });
    await writeFile(file, text, 'utf-8');
    const past = new Date('2026-01-01T00:00:00.000Z');
    await utimes(file, past, past);

    const error: unknown = await loadSyncSession('future', tmpDir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionSchemaError);
    expect((error as SessionSchemaError).kind).toBe('newer');
    expect((error as Error).message).toContain(
      `newer version of ${PRODUCT_NAME} (session schema 2; this version reads up to 1)`
    );

    expect(await readFile(file, 'utf-8')).toBe(text);
    expect((await stat(file)).mtimeMs).toBe(past.getTime());
  });

  it.each([
    ['a string', '1'],
    ['zero', 0],
    ['a fraction', 1.5],
    ['null', null],
  ])('refuses a schemaVersion that is %s as one it does not know', async (_name, version) => {
    const text = JSON.stringify({ ...session({ id: 'odd' }), schemaVersion: version });
    await writeFile(path.join(tmpDir, 'odd.json'), text, 'utf-8');
    const error: unknown = await loadSyncSession('odd', tmpDir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionSchemaError);
    expect((error as SessionSchemaError).kind).toBe('invalid');
  });

  it('a listing skips a newer-version file with one line naming it, and lists the rest', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await writeSyncSession(session({ id: 'good' }), tmpDir);
      const text = JSON.stringify({ ...session({ id: 'future' }), schemaVersion: 9 });
      await writeFile(path.join(tmpDir, 'future.json'), text, 'utf-8');

      expect((await listSyncSessions(tmpDir)).map((s) => s.id)).toEqual(['good']);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]![0])).toMatch(/future\.json.*newer version/);
      expect(await readFile(path.join(tmpDir, 'future.json'), 'utf-8')).toBe(text);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('removeSyncSessionFiles', () => {
  it('removes the session file and its crash-left temp files, and nothing of another session', async () => {
    await writeSyncSession(session({ id: 's-7101' }), tmpDir);
    await writeSyncSession(session({ id: 's-7101-b' }), tmpDir); // shares the id as a prefix
    const sidecars = ['s-7101.json.4f1c.tmp', 's-7101.json.9a0e.tmp'];
    for (const name of sidecars) await writeFile(path.join(tmpDir, name), '{', 'utf-8');
    await writeFile(path.join(tmpDir, 's-7101-b.json.77aa.tmp'), '{', 'utf-8');

    const removed = await removeSyncSessionFiles('s-7101', tmpDir);

    expect(removed.sort()).toEqual(['s-7101.json', ...sidecars].sort());
    expect((await readdir(tmpDir)).sort()).toEqual(['s-7101-b.json', 's-7101-b.json.77aa.tmp']);
  });

  it('removes the sidecars before the session file, so an interrupted removal is finished later', async () => {
    await writeSyncSession(session({ id: 's1' }), tmpDir);
    await writeFile(path.join(tmpDir, 's1.json.aa.tmp'), '{', 'utf-8');
    expect(await removeSyncSessionFiles('s1', tmpDir)).toEqual(['s1.json.aa.tmp', 's1.json']);
  });
});

describe("readSessionDirectory and its signature (the retention rule's view, DECISIONS #125)", () => {
  it('names each file by its file name, whatever id it holds, with its finish and file times', async () => {
    await writeSyncSession(
      session({ id: 's1', status: 'imported', finishedAt: '2026-08-01T00:00:00.000Z' }),
      tmpDir
    );
    await writeFile(
      path.join(tmpDir, 'stray.json'),
      JSON.stringify(session({ id: 's1' })),
      'utf-8'
    );

    const { entries } = await readSessionDirectory(tmpDir);
    const byFile = new Map(entries.map((e) => [e.fileId, e]));
    expect([...byFile.keys()].sort()).toEqual(['s1', 'stray']);
    expect(byFile.get('stray')?.summary.id).toBe('s1'); // the content's id, kept as it is
    expect(byFile.get('s1')?.finishedAt).toBe('2026-08-01T00:00:00.000Z');
    expect(byFile.get('stray')).not.toHaveProperty('finishedAt');
    expect(byFile.get('s1')?.mtimeMs).toBe((await stat(path.join(tmpDir, 's1.json'))).mtimeMs);
  });

  it('a signature is equal while nothing changed, and differs after a rewrite, an addition or a removal', async () => {
    await writeSyncSession(session({ id: 's1' }), tmpDir);
    const { signature } = await readSessionDirectory(tmpDir);
    expect(await sessionDirectorySignature(tmpDir)).toEqual(signature);

    await writeSyncSession(session({ id: 's1', ynabAccountName: 'renamed' }), tmpDir);
    expect(await sessionDirectorySignature(tmpDir)).not.toEqual(signature);

    const rewritten = await sessionDirectorySignature(tmpDir);
    await writeSyncSession(session({ id: 's2' }), tmpDir);
    expect((await sessionDirectorySignature(tmpDir)).size).toBe(rewritten.size + 1);
    await rm(path.join(tmpDir, 's2.json'));
    expect(await sessionDirectorySignature(tmpDir)).toEqual(rewritten);
  });

  it('throws for a directory that cannot be listed: it is not an empty one', async () => {
    const notADirectory = path.join(tmpDir, 'file');
    await writeFile(notADirectory, 'x');
    await expect(readSessionDirectory(notADirectory)).rejects.toThrow('ENOTDIR');
    await expect(sessionDirectorySignature(notADirectory)).rejects.toThrow('ENOTDIR');
    await expect(listSyncSessions(notADirectory)).rejects.toThrow('ENOTDIR');
  });

  it('is empty for a directory that is not there', async () => {
    expect((await sessionDirectorySignature(path.join(tmpDir, 'none'))).size).toBe(0);
    expect(await readSessionDirectory(path.join(tmpDir, 'none'))).toEqual({
      entries: [],
      signature: new Map(),
      skipped: [],
    });
  });
});

// --- Retrying the missing dates of a partly synced account ---

describe('mergeFetchedRows', () => {
  const tx = (description: string) => providerTx({ description });
  const win = (start: string, end: string) => ({ start, end });

  it('puts the rows of a retried window back in their place, each window in fetch order', () => {
    const prior = session({
      partialSync: {
        succeededWindows: [win('2026-01-01', '2026-01-31'), win('2026-03-01', '2026-03-31')],
        missingWindows: [win('2026-02-01', '2026-02-28')],
        fetchedRows: [
          { window: win('2026-01-01', '2026-01-31'), rows: [tx('jan b'), tx('jan a')] },
          { window: win('2026-03-01', '2026-03-31'), rows: [tx('mar')] },
        ],
      },
    });
    const merged = mergeFetchedRows(prior, [
      { window: win('2026-02-01', '2026-02-28'), rows: [tx('feb')] },
    ]);
    expect(merged.flatMap((g) => g.rows.map((r) => r.description))).toEqual([
      'jan b',
      'jan a',
      'feb',
      'mar',
    ]);
  });

  it('is just the fetched windows with no prior session', () => {
    const only = [{ window: win('2026-01-01', '2026-01-31'), rows: [tx('a')] }];
    expect(mergeFetchedRows(null, only)).toEqual(only);
  });
});

describe('preserveReviewEdits', () => {
  it('carries an edit onto the same bank row, under the new row id', () => {
    const withId = providerTx({ identifier: 'a' });
    const noId = providerTx({ description: 'No id' });
    const prior = session({
      newTransactions: [
        candidateRow({ rowId: 'new-1', provider: withId, memo: 'first', reviewStatus: 'approved' }),
        candidateRow({ rowId: 'new-2', provider: noId, memo: 'second' }),
      ],
    });
    const added = candidateRow({ rowId: 'new-1', provider: providerTx({ identifier: 'b' }) });
    const next = session({
      newTransactions: [
        added,
        candidateRow({ rowId: 'new-2', provider: withId }),
        candidateRow({ rowId: 'new-3', provider: noId }),
      ],
    });

    const [fresh, first, second] = preserveReviewEdits(prior, next).newTransactions;

    expect(fresh).toEqual(added);
    expect(first).toMatchObject({ rowId: 'new-2', memo: 'first', reviewStatus: 'approved' });
    expect(second).toMatchObject({ rowId: 'new-3', memo: 'second' });
  });

  it('gives each of two identical rows its own edit, once', () => {
    const tx = providerTx({ description: 'Twice' });
    const prior = session({
      newTransactions: [
        candidateRow({ rowId: 'new-1', provider: tx, memo: 'one' }),
        candidateRow({ rowId: 'new-2', provider: tx, memo: 'two' }),
      ],
    });
    const next = session({
      newTransactions: ['new-1', 'new-2'].map((rowId) => candidateRow({ rowId, provider: tx })),
    });

    expect(preserveReviewEdits(prior, next).newTransactions.map((r) => r.memo)).toEqual([
      'one',
      'two',
    ]);
  });

  it('carries nothing onto lookalikes when there are more of them than were reviewed', () => {
    const tx = providerTx({ description: 'Twice' });
    const prior = session({
      newTransactions: [candidateRow({ rowId: 'new-1', provider: tx, reviewStatus: 'approved' })],
    });
    const next = session({
      newTransactions: ['new-1', 'new-2'].map((rowId) => candidateRow({ rowId, provider: tx })),
    });

    expect(preserveReviewEdits(prior, next).newTransactions).toEqual(next.newTransactions);
  });

  it('carries a pending update only while YNAB row and bank row are both the same', () => {
    const prior = session({ pendingUpdates: [pendingRow({ memo: 'edited' })] });
    const same = preserveReviewEdits(
      prior,
      session({ pendingUpdates: [pendingRow({ rowId: 'upd-9' })] })
    );
    expect(same.pendingUpdates[0]).toMatchObject({ rowId: 'upd-9', memo: 'edited' });

    const otherBankRow = pendingRow({ provider: providerTx({ identifier: 'other' }) });
    const moved = preserveReviewEdits(prior, session({ pendingUpdates: [otherBankRow] }));
    expect(moved.pendingUpdates).toEqual([otherBankRow]);
  });
});

// A bank row with no identifier of its own (the shared builder always gives one).
const idLess = (memo: string): ProviderTransaction => ({
  date: '2025-01-15',
  amount: -100,
  description: 'Shop',
  type: 'normal',
  memo,
});

describe('preserveReviewEdits — a row the new session still ignores', () => {
  const candidate = candidateRow({ rowId: 'new-1', memo: null });
  const match = pendingRow({ rowId: 'upd-1' });

  it.each([
    ['approved', ['ign-1'], 0],
    ['pending', ['ign-1'], 0],
    ['skipped', [], 1],
  ] as const)('%s in the older one: in review %j', (reviewStatus, rowIds, ignored) => {
    const sides = [
      {
        prior: session({ newTransactions: [{ ...candidate, reviewStatus }] }),
        entry: { side: 'new' as const, row: { ...candidate, rowId: 'ign-1' } },
      },
      {
        prior: session({ pendingUpdates: [{ ...match, reviewStatus }] }),
        entry: { side: 'pending' as const, row: { ...match, rowId: 'ign-1' } },
      },
    ];
    for (const { prior, entry } of sides) {
      const next = session({ newTransactions: [], pendingUpdates: [], ignoredRows: [entry] });
      const carried = preserveReviewEdits(prior, next);
      const offered = [...carried.newTransactions, ...carried.pendingUpdates];
      expect(offered.map((r) => r.rowId)).toEqual(rowIds);
      expect(offered.every((r) => r.reviewStatus === reviewStatus)).toBe(true);
      expect(carried.ignoredRows).toHaveLength(ignored);
    }
  });

  it('is restored as often as the older one offers it, never more', () => {
    const entry = (rowId: string) => ({ side: 'new' as const, row: { ...candidate, rowId } });
    const carried = preserveReviewEdits(
      session({ newTransactions: [candidate] }),
      session({ newTransactions: [], ignoredRows: [entry('ign-1'), entry('ign-2')] })
    );
    expect(carried.newTransactions.map((r) => r.rowId)).toEqual(['ign-1']);
    expect(carried.ignoredRows?.map((e) => e.row.rowId)).toEqual(['ign-2']);
  });
});

describe('preserveReviewEdits — what is never carried', () => {
  it('starts a lookalike over when the one it was reviewed as may be gone', () => {
    const memoOf = idLess;
    const prior = session({
      newTransactions: [
        candidateRow({ rowId: 'a', provider: memoOf('first'), reviewStatus: 'approved' }),
        candidateRow({ rowId: 'b', provider: memoOf('first') }),
      ],
    });
    // Only one of the two lookalikes is still new (the other found a YNAB match).
    const remaining = candidateRow({ rowId: 'x', provider: memoOf('first') });

    const [row] = preserveReviewEdits(
      prior,
      session({ newTransactions: [remaining] })
    ).newTransactions;

    expect(row).toEqual(remaining);
  });

  it('starts identifier-bearing lookalikes over when one of two disappears', () => {
    const recurring = (memo: string) =>
      providerTx({
        date: '2026-01-10',
        amount: -50,
        description: 'Gym',
        identifier: 'hp-rec',
        memo,
      });
    const prior = session({
      newTransactions: [
        candidateRow({ rowId: 'a', provider: recurring('first'), reviewStatus: 'approved' }),
        candidateRow({ rowId: 'b', provider: recurring('second') }),
      ],
    });
    const remaining = candidateRow({ rowId: 'x', provider: recurring('second') });

    const [row] = preserveReviewEdits(
      prior,
      session({ newTransactions: [remaining] })
    ).newTransactions;

    expect(row).toEqual(remaining);
  });

  // A and B differ only in their original amount. A held a pending YNAB row and B was approved
  // as new; a retry then gave that YNAB row to another charge, so A is new too.
  it('never moves an approval to a lookalike that differs in any bank field', () => {
    const a = { ...idLess('same'), originalAmount: -20, originalCurrency: 'USD' };
    const b = { ...idLess('same'), originalAmount: -30, originalCurrency: 'USD' };
    const prior = session({
      newTransactions: [candidateRow({ rowId: 'b', provider: b, reviewStatus: 'approved' })],
    });
    const freshA = candidateRow({ rowId: 'x', provider: a });
    const freshB = candidateRow({ rowId: 'y', provider: b });

    const rows = preserveReviewEdits(
      prior,
      session({ newTransactions: [freshA, freshB] })
    ).newTransactions;

    expect(rows[0]).toEqual(freshA);
    expect(rows[1]).toMatchObject({ rowId: 'y', reviewStatus: 'approved' });
  });

  it('tells two charges that differ in memo apart', () => {
    const shop = idLess;
    const prior = session({
      newTransactions: [
        candidateRow({ rowId: 'a', provider: shop('first'), reviewStatus: 'approved' }),
      ],
    });
    const other = candidateRow({ rowId: 'x', provider: shop('second') });

    expect(
      preserveReviewEdits(prior, session({ newTransactions: [other] })).newTransactions
    ).toEqual([other]);
  });

  it('reviews a pending update again when its YNAB row changed since it was approved', () => {
    const prior = session({
      pendingUpdates: [
        pendingRow({
          memo: 'old',
          reviewStatus: 'approved',
          ynabTransaction: ynabTx({ id: 'y1', memo: 'old' }),
        }),
      ],
    });
    const fresh = pendingRow({
      rowId: 'upd-2',
      memo: 'edited in YNAB',
      ynabTransaction: ynabTx({ id: 'y1', memo: 'edited in YNAB' }),
      categoryLocked: true,
    });

    const [row] = preserveReviewEdits(prior, session({ pendingUpdates: [fresh] })).pendingUpdates;

    expect(row).toEqual(fresh);
  });

  it('keeps the fresh lock on a pending update it carries', () => {
    const ynab = ynabTx({ id: 'y1' });
    const prior = session({
      pendingUpdates: [pendingRow({ memo: 'mine', ynabTransaction: ynab })],
    });
    const fresh = pendingRow({ rowId: 'upd-2', ynabTransaction: ynab, categoryLocked: true });

    const [row] = preserveReviewEdits(prior, session({ pendingUpdates: [fresh] })).pendingUpdates;

    expect(row).toMatchObject({ rowId: 'upd-2', memo: 'mine', categoryLocked: true });
  });
});

describe('loading the session a retry completes', () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'prior-session-'));
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const missing = [
    { start: '2026-03-01', end: '2026-03-31' },
    { start: '2026-01-01', end: '2026-01-31' },
  ];
  const partial = (overrides: Parameters<typeof session>[0] = {}) =>
    session({
      id: 'partial',
      partialSync: {
        succeededWindows: [{ start: '2026-02-01', end: '2026-02-28' }],
        missingWindows: missing,
        fetchedRows: [],
      },
      ...overrides,
    });
  const load = (priorSessionId?: string, expected?: typeof missing) =>
    loadPriorSyncSession('acct-1', priorSessionId, expected, tmpDir);

  it.each([
    ['no session id', undefined, missing],
    ['no missing dates', 'partial', undefined],
  ])('refuses a retry that names %s, however a session waits', async (_words, id, expected) => {
    await writeSyncSession(partial(), tmpDir);

    const result = await load(id, expected);
    expect(result).toMatchObject({ status: 'superseded' });
    expect(result).toHaveProperty('reason', expect.stringContaining('must name'));
  });

  it('accepts the named session, whatever the order of its missing dates', async () => {
    await writeSyncSession(partial(), tmpDir);

    expect(await load('partial', [...missing].reverse())).toMatchObject({
      status: 'ok',
      session: { id: 'partial' },
    });
  });

  it.each([
    ['no longer exists', null, missing],
    ['belongs to another account', partial({ ynabAccountId: 'acct-2' }), missing],
    ['already finished', partial({ status: 'closed' }), missing],
    ['not a partly synced one', session({ id: 'partial' }), missing],
    ['different missing dates', partial(), [itemAt(missing, 0)]],
    [
      'different missing dates',
      partial(),
      [itemAt(missing, 0), { start: '2026-01-01', end: '2026-01-30' }],
    ],
  ])('refuses a session that %s', async (words, stored, expected) => {
    if (stored) await writeSyncSession(stored, tmpDir);

    const result = await load('partial', expected);

    expect(result).toMatchObject({ status: 'superseded' });
    expect(result).toHaveProperty('reason', expect.stringContaining(words));
  });

  it('refuses a session that a newer waiting one superseded', async () => {
    await writeSyncSession(partial(), tmpDir);
    await writeSyncSession(session({ id: 'newer', createdAt: '2026-02-02T10:00:00.000Z' }), tmpDir);

    expect(await load('partial', missing)).toEqual({
      status: 'superseded',
      reason: 'A newer sync session superseded the partial sync.',
    });
  });

  it('refuses a session that a newer finished one superseded', async () => {
    await writeSyncSession(partial(), tmpDir);
    await writeSyncSession(
      session({ id: 'newer', status: 'closed', createdAt: '2026-02-02T10:00:00.000Z' }),
      tmpDir
    );

    expect(await load('partial', missing)).toMatchObject({
      status: 'superseded',
      reason: 'A newer sync session superseded the partial sync.',
    });
  });

  it('throws for a session file it cannot read, rather than calling it gone', async () => {
    await writeFile(path.join(tmpDir, 'partial.json'), '{');

    await expect(load('partial', missing)).rejects.toThrow();
  });
});

describe('session budgetId', () => {
  it('records budgetId when provided to createSyncSession', () => {
    const s = createSyncSession({ ...makeBaseParams(), budgetId: 'budget-123' });
    expect(s.budgetId).toBe('budget-123');
  });

  it('loads a session file written before budgetId existed', async () => {
    const legacy = session({ id: 'legacy-no-budget' });
    delete legacy.budgetId;
    await writeFile(path.join(tmpDir, 'legacy-no-budget.json'), JSON.stringify(legacy), 'utf-8');
    const loaded = await loadSyncSession('legacy-no-budget', tmpDir);
    expect(loaded.id).toBe('legacy-no-budget');
    expect(loaded.budgetId).toBeUndefined();
  });
});

describe('createSyncSession — includeDetailsInMemo', () => {
  const foreignTx = providerTx({
    amount: -146.8,
    originalAmount: -40,
    originalCurrency: 'USD',
    type: 'installments',
    installments: { number: 4, total: 12 },
    description: 'Flight',
  });

  const ynabPending = ynabTx({
    id: 'ynab-p1',
    amount: -146_800,
    memo: 'My YNAB note',
    cleared: 'uncleared',
  });

  it('is off by default: leaves new row memo untouched', () => {
    const base = makeBaseParams();
    const session = createSyncSession({
      ...base,
      matchResult: makeMatchResult({ newTransactions: [foreignTx] }),
    });
    expect(itemAt(session.newTransactions, 0).memo).toBeNull();
  });

  it('when enabled, puts original currency/amount and instalment into a new row memo', () => {
    const base = makeBaseParams();
    const session = createSyncSession({
      ...base,
      includeDetailsInMemo: true,
      matchResult: makeMatchResult({ newTransactions: [foreignTx] }),
    });
    expect(itemAt(session.newTransactions, 0).memo).toBe('USD 40.00 · 4 of 12');
  });

  it('when enabled, a pending update memo still starts from YNAB', () => {
    const base = makeBaseParams();
    const session = createSyncSession({
      ...base,
      includeDetailsInMemo: true,
      matchResult: makeMatchResult({
        pendingMatches: [{ provider: foreignTx, ynab: ynabPending }],
      }),
    });
    expect(itemAt(session.pendingUpdates, 0).memo).toBe('My YNAB note');
  });
});
