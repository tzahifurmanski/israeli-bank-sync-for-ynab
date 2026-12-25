import { jest } from '@jest/globals';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildDecisionLookup,
  isSettled,
  isSettledWithOther,
  isKeyOnlySettlement,
  isFallbackKey,
  isUniquelyKeyed,
  keepReconciliations,
  upsertDecision,
  pruneDecisions,
  decisionsForSession,
  ignoresForSession,
  isIgnored,
  ignoreReason,
  upsertIgnore,
  removeIgnore,
  emptyDecisionStore,
  DEFAULT_DECISION_MAX_AGE_MS,
  type IgnoreEntry,
  DECISION_SCHEMA_VERSION,
  EMPTY_DECISION_LOOKUP,
  type StoredDecision,
  type SyncDecision,
  type SyncDecisionStore,
} from './sync-decisions.js';
import { loadDecisionStore, updateDecisionStore } from './sync-decisions-io.js';
import { providerKey, toMilliunits } from './matcher.js';
import type { ProviderTransaction, SyncSession } from './types.js';
import {
  decisionStore as store,
  syncDecision as decision,
  candidateRow,
  pendingRow,
} from './test-support/index.js';

// --- helpers ---

/** A fetch holding no bank row: whether an absent owner still reserves its YNAB row. */
const NOTHING_FETCHED: ReadonlySet<string> = new Set();

const tx = (over: Partial<ProviderTransaction> = {}): ProviderTransaction => ({
  date: '2026-07-19',
  amount: -187.36,
  description: 'חברת פרטנר תקשורת בע"מ (הו"ק)',
  type: 'normal',
  ...over,
});

/**
 * Schema-1 dismissals — the two shapes this version must stop honoring: a REJECTED pair
 * (skipped pending update) and an IGNORE (skipped new row, no `ynabTransactionId` key at all).
 */
const legacyRejectedPair = (over: Partial<SyncDecision> = {}): StoredDecision => ({
  ...decision(over),
  outcome: 'rejected',
});

/** A schema-1 ignore had NO `ynabTransactionId` key at all — not one set to undefined. */
const legacyIgnore = (over: Partial<SyncDecision> = {}): StoredDecision => {
  const base = decision(over);
  return {
    ynabAccountId: base.ynabAccountId,
    providerKey: base.providerKey,
    at: base.at,
    outcome: 'rejected',
  } as StoredDecision;
};

const legacyStore = (decisions: StoredDecision[] = []): SyncDecisionStore => ({
  schemaVersion: 1,
  decisions,
});

// --- providerKey ---

describe('providerKey', () => {
  it('uses the provider identifier AND the date when present (stable across syncs)', () => {
    expect(providerKey(tx({ identifier: '30000000950' }))).toBe('30000000950|2026-07-19');
  });

  it('keeps the same recurring reference in two months apart', () => {
    // Hapoalim reuses one reference for every instance of a recurring payment, so an
    // identifier-only key made June's reconciliation look like September's row.
    const june = providerKey(tx({ identifier: '4000505', date: '2026-06-05' }));
    const september = providerKey(tx({ identifier: '4000505', date: '2026-09-05' }));
    expect(june).not.toBe(september);
  });

  it('falls back to date|amount|normalized-description when there is no identifier', () => {
    expect(providerKey(tx())).toBe('2026-07-19|-187.36|חברת פרטנר תקשורת בע"מ (הו"ק)');
  });

  it('normalizes the fallback description so casing/spacing drift does not fork the key', () => {
    const a = providerKey(tx({ description: 'Cafe   Aroma' }));
    const b = providerKey(tx({ description: '  cafe aroma ' }));
    expect(a).toBe(b);
  });

  it('keeps rows on the same day with different amounts distinct', () => {
    expect(providerKey(tx({ amount: -6.45 }))).not.toBe(providerKey(tx({ amount: -187.36 })));
  });
});

describe('isUniquelyKeyed', () => {
  it('accepts a real provider identifier', () => {
    expect(isUniquelyKeyed(tx({ identifier: '30000000950' }))).toBe(true);
  });

  it('rejects a missing identifier', () => {
    const noId = tx();
    delete (noId as { identifier?: string }).identifier;
    expect(isUniquelyKeyed(noId)).toBe(false);
  });

  it('rejects stringified-nullish sentinels and blanks', () => {
    expect(isUniquelyKeyed(tx({ identifier: 'undefined' }))).toBe(false);
    expect(isUniquelyKeyed(tx({ identifier: 'null' }))).toBe(false);
    expect(isUniquelyKeyed(tx({ identifier: '   ' }))).toBe(false);
  });
});

// --- keepReconciliations (the schema-1 migration) ---

describe('keepReconciliations', () => {
  it('keeps a reconciliation untouched', () => {
    expect(keepReconciliations([decision()])).toEqual([decision()]);
  });

  it('drops a schema-1 REJECTED pair — a skip no longer suppresses anything', () => {
    expect(keepReconciliations([legacyRejectedPair()])).toEqual([]);
  });

  it('drops a schema-1 IGNORE entry (a skipped new row)', () => {
    expect(keepReconciliations([legacyIgnore()])).toEqual([]);
  });

  it('strips the schema-1 outcome field so it is never written back out', () => {
    const legacyImported: StoredDecision = { ...decision(), outcome: 'imported' };
    expect(keepReconciliations([legacyImported])[0]).not.toHaveProperty('outcome');
  });

  it('drops malformed entries (no account id, key, or YNAB row)', () => {
    expect(
      keepReconciliations([
        decision({ ynabAccountId: '' }),
        decision({ providerKey: '' }),
        decision({ ynabTransactionId: '' }),
      ])
    ).toEqual([]);
  });

  it('tolerates a missing array', () => {
    expect(keepReconciliations(undefined as unknown as StoredDecision[])).toEqual([]);
  });
});

// --- buildDecisionLookup / isSettled ---

describe('buildDecisionLookup', () => {
  it('indexes a reconciliation by YNAB transaction id', () => {
    const lookup = buildDecisionLookup(store([decision()]));
    expect(isSettled(lookup, 'ynab-1', '30000000950', -187360)).toBe(true);
  });

  it('does not treat a different bank transaction as settled against the same YNAB row', () => {
    const lookup = buildDecisionLookup(store([decision()]));
    expect(isSettled(lookup, 'ynab-1', 'other-key', -187360)).toBe(false);
    expect(isSettledWithOther(lookup, 'ynab-1', 'other-key', -187360, NOTHING_FETCHED)).toBe(true);
  });

  it('reports settledWithOther as false for the key that actually settled the row', () => {
    const lookup = buildDecisionLookup(store([decision()]));
    expect(isSettledWithOther(lookup, 'ynab-1', '30000000950', -187360, NOTHING_FETCHED)).toBe(
      false
    );
  });

  it('does NOT index a schema-1 rejected pair — the row comes back for review', () => {
    const lookup = buildDecisionLookup(legacyStore([legacyRejectedPair()]));
    expect(isSettled(lookup, 'ynab-1', '30000000950', -187360)).toBe(false);
    expect(lookup.settled.size).toBe(0);
  });

  it('does NOT index a schema-1 ignore entry', () => {
    expect(buildDecisionLookup(legacyStore([legacyIgnore()])).settled.size).toBe(0);
  });

  it('tolerates a missing/blank decisions array', () => {
    expect(buildDecisionLookup({} as SyncDecisionStore).settled.size).toBe(0);
    expect(buildDecisionLookup(store()).settled.size).toBe(0);
    expect(buildDecisionLookup(emptyDecisionStore()).settled.size).toBe(0);
  });

  it('skips entries missing an account id or provider key', () => {
    const lookup = buildDecisionLookup(
      store([
        decision({ ynabAccountId: '', providerKey: 'k1' }),
        decision({ providerKey: '', ynabTransactionId: 'ynab-2' }),
      ])
    );
    expect(lookup.settled.size).toBe(0);
  });
});

describe('bankAmount — telling same-key siblings apart (2026-09-27)', () => {
  // Hapoalim puts one reference on several same-day rows, so the key alone cannot say WHICH of
  // them owns a reconciled YNAB row. An entry that records the bank amount can.
  const lookup = buildDecisionLookup(store([decision({ bankAmount: -2800000 })]));

  it('is settled only for the bank row whose amount it recorded', () => {
    expect(isSettled(lookup, 'ynab-1', '30000000950', -2800000)).toBe(true);
    expect(isSettled(lookup, 'ynab-1', '30000000950', -1900000)).toBe(false);
  });

  it('treats a same-key sibling with another amount as OTHER, so no tier lets it claim the row', () => {
    expect(isSettledWithOther(lookup, 'ynab-1', '30000000950', -1900000, NOTHING_FETCHED)).toBe(
      true
    );
    expect(isSettledWithOther(lookup, 'ynab-1', '30000000950', -2800000, NOTHING_FETCHED)).toBe(
      false
    );
  });

  it('an entry without bankAmount (written before 2026-09-27) still settles on the key alone', () => {
    const legacy = buildDecisionLookup(store([decision()]));
    expect(isSettled(legacy, 'ynab-1', '30000000950', -1900000)).toBe(true);
    expect(isKeyOnlySettlement(legacy, 'ynab-1')).toBe(true);
    expect(isKeyOnlySettlement(lookup, 'ynab-1')).toBe(false);
    expect(isKeyOnlySettlement(lookup, 'unknown')).toBe(false);
  });

  it('keepReconciliations carries bankAmount through a rewrite, and drops a non-integer one', () => {
    expect(keepReconciliations([decision({ bankAmount: -2800000 })])[0]?.bankAmount).toBe(-2800000);
    expect(
      keepReconciliations([decision({ bankAmount: 'x' as unknown as number })])[0]
    ).not.toHaveProperty('bankAmount');
    expect(keepReconciliations([decision()])[0]).not.toHaveProperty('bankAmount');
  });
});

describe('EMPTY_DECISION_LOOKUP', () => {
  it('answers false for everything (the "no ledger" default)', () => {
    expect(isSettled(EMPTY_DECISION_LOOKUP, 'ynab-1', 'k', 0)).toBe(false);
    expect(isSettledWithOther(EMPTY_DECISION_LOOKUP, 'ynab-1', 'k', 0, NOTHING_FETCHED)).toBe(
      false
    );
  });
});

describe('an owner keyed without a bank identifier, gone from the fetch (2026-11-15)', () => {
  // A card company gives a still-pending charge no identifier, so its reconciliation is keyed by
  // the fallback `date|amount|description`. When the card posts it, the row comes back with an
  // identifier (often with another date and description too): a new key. The old owner never
  // returns, so once it is missing from the fetch it no longer reserves its YNAB row.
  const pending = tx({ date: '2026-11-15', amount: -1400, description: 'Office Hub Ltd' });
  const pendingKey = providerKey(pending);
  const postedKey = '30000000001|2026-11-14';
  const lookup = buildDecisionLookup(
    store([decision({ providerKey: pendingKey, bankAmount: -1400000 })])
  );

  it("isFallbackKey reads providerKey's fallback form, and only it", () => {
    expect(isFallbackKey(pendingKey)).toBe(true);
    expect(isFallbackKey(providerKey(tx({ amount: 12 })))).toBe(true);
    // A stringified-nullish identifier is no identifier: providerKey falls back.
    expect(isFallbackKey(providerKey(tx({ identifier: 'undefined' })))).toBe(true);
    expect(isFallbackKey(providerKey(tx({ identifier: '30000000001' })))).toBe(false);
    // An identifier shaped like a date still keys by identifier.
    expect(isFallbackKey(providerKey(tx({ identifier: '2026-11-15' })))).toBe(false);
    expect(isFallbackKey('30000000950')).toBe(false); // the pre-schema-3 shape
  });

  it('reserves the row while that owner is still in the fetch', () => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([pendingKey, postedKey]))
    ).toBe(true);
  });

  it('releases the row once that owner is missing from the fetch', () => {
    expect(isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([postedKey]))).toBe(
      false
    );
  });

  it('an owner keyed by its identifier keeps the row even when missing (it may have aged out)', () => {
    const identified = buildDecisionLookup(
      store([decision({ providerKey: '30000000009|2026-11-15', bankAmount: -1400000 })])
    );
    expect(isSettledWithOther(identified, 'ynab-1', postedKey, -1400000, NOTHING_FETCHED)).toBe(
      true
    );
  });

  it('does not release a fallback-keyed owner whose date fell outside fetchedWindows', () => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([postedKey]), [
        { start: '2026-10-01', end: '2026-10-31' },
      ])
    ).toBe(true);
  });

  it.each([
    ['after', { start: '2026-11-01', end: '2026-11-14' }],
    ['before', { start: '2026-11-16', end: '2026-11-30' }],
  ])('holds a fallback-keyed owner dated one day %s a fetched window', (_side, window) => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([postedKey]), [window])
    ).toBe(true);
  });

  it('still releases a fallback-keyed owner whose date fell inside fetchedWindows', () => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([postedKey]), [
        { start: '2026-11-01', end: '2026-11-30' },
      ])
    ).toBe(false);
  });

  it('holds an owner dated inside fetchedWindows while its key is still in the fetch', () => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([pendingKey, postedKey]), [
        { start: '2026-11-01', end: '2026-11-30' },
      ])
    ).toBe(true);
  });

  it.each([
    ['first', { start: '2026-11-15', end: '2026-11-30' }],
    ['last', { start: '2026-11-01', end: '2026-11-15' }],
  ])("counts a fetched window's %s day as fetched", (_day, window) => {
    expect(
      isSettledWithOther(lookup, 'ynab-1', postedKey, -1400000, new Set([postedKey]), [window])
    ).toBe(false);
  });
});

// --- upsertDecision ---

describe('upsertDecision', () => {
  it('appends a brand-new decision', () => {
    const next = upsertDecision(store(), decision());
    expect(next.decisions).toHaveLength(1);
    expect(next.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
  });

  it('does not duplicate a slot when the same decision is recorded twice', () => {
    const s = upsertDecision(store([decision()]), decision());
    expect(s.decisions).toHaveLength(1);
  });

  it('refreshes the timestamp when the same pair is re-recorded', () => {
    const s = store([decision()]);
    const next = upsertDecision(s, decision({ at: '2026-08-01T00:00:00.000Z' }));
    expect(next).not.toBe(s);
    expect(next.decisions).toHaveLength(1);
    expect(next.decisions[0]?.at).toBe('2026-08-01T00:00:00.000Z');
  });

  it('keeps decisions for different YNAB rows side by side', () => {
    let s = upsertDecision(store(), decision());
    s = upsertDecision(s, decision({ ynabTransactionId: 'ynab-2', providerKey: '30000000949' }));
    expect(s.decisions).toHaveLength(2);
  });

  it('refuses an entry with no provider key', () => {
    const s = store();
    expect(upsertDecision(s, decision({ providerKey: '' }))).toBe(s);
  });

  it('refuses an entry with no YNAB row — there are no account-scoped ignores any more', () => {
    const s = store();
    expect(upsertDecision(s, legacyIgnore())).toBe(s);
  });
});

// --- pruneDecisions ---

describe('pruneDecisions', () => {
  const now = Date.parse('2026-07-25T00:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;

  it('drops decisions older than the max age', () => {
    const s = store([
      decision({ at: new Date(now - 400 * DAY).toISOString() }),
      decision({ ynabTransactionId: 'ynab-2', at: new Date(now - 10 * DAY).toISOString() }),
    ]);
    const next = pruneDecisions(s, 365 * DAY, now);
    expect(next.decisions).toHaveLength(1);
    expect(next.decisions[0]?.ynabTransactionId).toBe('ynab-2');
  });

  it('returns the SAME ref when nothing is stale (no needless write)', () => {
    const s = store([decision({ at: new Date(now - DAY).toISOString() })]);
    expect(pruneDecisions(s, 365 * DAY, now)).toBe(s);
  });

  it('keeps entries with an unparseable timestamp rather than silently dropping them', () => {
    const s = store([decision({ at: 'not-a-date' })]);
    expect(pruneDecisions(s, 365 * DAY, now).decisions).toHaveLength(1);
  });
});

// --- decisionsForSession ---

describe('decisionsForSession', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    reviewStatus: 'imported',
    provider: tx({ identifier: 'bank-1' }),
    ...over,
  });

  const session = (over: Record<string, unknown> = {}) => ({
    ynabAccountId: 'acct-1',
    newTransactions: [],
    pendingUpdates: [],
    ...over,
  });

  it('records an IMPORTED pending update as a reconciliation against its YNAB row', () => {
    const drafts = decisionsForSession(
      session({ pendingUpdates: [row({ ynabTransaction: { id: 'ynab-1' } })] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([
      {
        ynabAccountId: 'acct-1',
        providerKey: 'bank-1|2026-07-19',
        ynabTransactionId: 'ynab-1',
        bankAmount: -187360,
      },
    ]);
  });

  it('records the bank amount (milliunits) when given one — what tells same-key siblings apart', () => {
    const drafts = decisionsForSession(
      session({ pendingUpdates: [row({ ynabTransaction: { id: 'ynab-1' } })] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([
      {
        ynabAccountId: 'acct-1',
        providerKey: 'bank-1|2026-07-19',
        ynabTransactionId: 'ynab-1',
        bankAmount: -187360,
      },
    ]);
  });

  it('records NOTHING for a skipped pending update — skip is "not now", not "never"', () => {
    const drafts = decisionsForSession(
      session({
        pendingUpdates: [row({ reviewStatus: 'skipped', ynabTransaction: { id: 'ynab-1' } })],
      }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('records NOTHING for a skipped new row', () => {
    const drafts = decisionsForSession(
      session({ newTransactions: [row({ reviewStatus: 'skipped' })] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('records NOTHING for an imported new row (its import_id is what YNAB persists)', () => {
    const drafts = decisionsForSession(
      session({ newTransactions: [row()] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('records an imported pending update with no identifier (keyed by the YNAB row)', () => {
    // Reconciliations carry the unique YNAB transaction id, so a shared date|amount|payee
    // fallback key cannot suppress an unrelated transaction.
    const noId = tx();
    delete (noId as { identifier?: string }).identifier;
    const drafts = decisionsForSession(
      session({ pendingUpdates: [row({ provider: noId, ynabTransaction: { id: 'ynab-1' } })] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.ynabTransactionId).toBe('ynab-1');
  });

  it('ignores rows that were never triaged — finishing must not bury unreviewed work', () => {
    const drafts = decisionsForSession(
      session({
        newTransactions: [row({ reviewStatus: 'pending' })],
        pendingUpdates: [row({ reviewStatus: 'pending', ynabTransaction: { id: 'ynab-1' } })],
      }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('ignores an approved row that never made it to YNAB — it must be retried, not buried', () => {
    const drafts = decisionsForSession(
      session({
        pendingUpdates: [row({ reviewStatus: 'approved', ynabTransaction: { id: 'ynab-1' } })],
      }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('skips a pending update with no YNAB transaction id (nothing to reconcile against)', () => {
    const drafts = decisionsForSession(
      session({ pendingUpdates: [row()] }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toEqual([]);
  });

  it('records the real VISA-7102 case once both פרטנר rows are imported', () => {
    const drafts = decisionsForSession(
      session({
        pendingUpdates: [
          row({
            provider: tx({ identifier: '30000000950' }),
            ynabTransaction: { id: 'aa000007-0000-4000-8000-000000000007_2026-07-18' },
          }),
          row({
            provider: tx({ identifier: '30000000949', amount: -6.45 }),
            ynabTransaction: { id: 'cc000001-0000-4000-8000-000000000001_2026-07-18' },
          }),
        ],
      }),
      providerKey,
      toMilliunits
    );
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => !!d.ynabTransactionId)).toBe(true);
  });
});

// --- file I/O ---

describe('loadDecisionStore / updateDecisionStore', () => {
  let dir: string;

  const writeRaw = (contents: unknown) =>
    writeFile(path.join(dir, 'sync-decisions.json'), JSON.stringify(contents), 'utf-8');

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sync-decisions-'));
    // A ledger that cannot be used is reported on console.error; keep the test output clean.
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('returns an empty store when the file does not exist', async () => {
    const loaded = await loadDecisionStore(dir);
    expect(loaded.decisions).toEqual([]);
    expect(loaded.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
  });

  it('warns (but still returns empty) when the file exists and cannot be read', async () => {
    // ENOENT is routine; anything else means the empty store we return is about to be
    // written back OVER a real ledger, which must not happen silently.
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // A directory where the file should be → EISDIR on read, not ENOENT.
      await mkdir(path.join(dir, 'sync-decisions.json'));
      const loaded = await loadDecisionStore(dir);
      expect(loaded.decisions).toEqual([]);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does NOT warn when the ledger simply does not exist yet', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await loadDecisionStore(dir);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('returns an empty store (never throws) on unparseable JSON', async () => {
    await writeFile(path.join(dir, 'sync-decisions.json'), '{not json', 'utf-8');
    await expect(loadDecisionStore(dir)).resolves.toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [],
    });
  });

  it('returns an empty store when the schema version is from the future', async () => {
    await writeRaw({ schemaVersion: 99, decisions: [decision()] });
    expect((await loadDecisionStore(dir)).decisions).toEqual([]);
  });

  // Was: "keeping reconciliations". Schema 3 re-keyed `providerKey`, so a pre-3 entry's key names
  // no row this version can recognize — and keeping it would make `isSettledWithOther` block the
  // very row it describes. See `DECISION_SCHEMA_VERSION`.
  it('drops every entry of a pre-schema-3 file, reconciliations included', async () => {
    await writeRaw({
      schemaVersion: 1,
      decisions: [
        { ...decision(), outcome: 'imported' },
        legacyRejectedPair({ ynabTransactionId: 'ynab-2' }),
        legacyIgnore({ providerKey: 'skipped-new-row' }),
      ],
    });

    const loaded = await loadDecisionStore(dir);

    expect(loaded.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
    expect(loaded.decisions).toEqual([]);
  });

  it('purges schema-1 dismissals from the FILE on the next write', async () => {
    await writeRaw({
      schemaVersion: 1,
      decisions: [legacyRejectedPair(), legacyIgnore({ providerKey: 'skipped-new-row' })],
    });

    // What the capture path does: one update that upserts. (The schema-1 file itself is kept,
    // moved to backups/, and never read again.)
    await updateDecisionStore(
      (loaded) => upsertDecision(loaded, decision({ ynabTransactionId: 'ynab-9' })),
      dir
    );

    const raw = await readFile(path.join(dir, 'sync-decisions.json'), 'utf-8');
    expect(raw).not.toContain('outcome');
    expect(raw).not.toContain('skipped-new-row');
  });

  it('round-trips a store through update + load', async () => {
    const s = upsertDecision(store(), decision());
    expect(await updateDecisionStore(() => s, dir)).toEqual(s);
    expect(await loadDecisionStore(dir)).toEqual(s);
  });

  it('writes pretty JSON (human-editable — the file is the escape hatch)', async () => {
    await updateDecisionStore(() => upsertDecision(store(), decision()), dir);
    const raw = await readFile(path.join(dir, 'sync-decisions.json'), 'utf-8');
    expect(raw).toContain('\n  ');
  });

  it('creates the directory when it is missing', async () => {
    const nested = path.join(dir, 'data');
    await updateDecisionStore(() => upsertDecision(store(), decision()), nested);
    expect((await loadDecisionStore(nested)).decisions).toHaveLength(1);
  });
});

// ── Ignores: Skip means "never offer this row again" (2026-09-30) ──────────────────────────────

describe('ignores — a skipped row is recorded and not offered again', () => {
  const ignore = (over: Partial<IgnoreEntry> = {}): IgnoreEntry => ({
    ynabAccountId: 'acct-7103',
    providerKey: '30000000799|2026-09-06',
    bankAmount: 0,
    description: 'דמי כרטיס בנק הפועלים מסטר',
    at: '2026-09-30T10:00:00.000Z',
    ...over,
  });

  describe('isIgnored', () => {
    const lookup = buildDecisionLookup({ ...store(), ignored: [ignore()] });

    it('matches the same account, key and amount (a new row)', () => {
      expect(isIgnored(lookup, 'acct-7103', '30000000799|2026-09-06', 0)).toBe(true);
    });

    it('does not match another account, key, or a RESTATED amount (worth another look)', () => {
      expect(isIgnored(lookup, 'acct-other', '30000000799|2026-09-06', 0)).toBe(false);
      expect(isIgnored(lookup, 'acct-7103', '30000000799|2026-10-06', 0)).toBe(false);
      expect(isIgnored(lookup, 'acct-7103', '30000000799|2026-09-06', -15000)).toBe(false);
    });

    it('scopes a pending-side ignore to its YNAB row', () => {
      const pend = buildDecisionLookup({
        ...store(),
        ignored: [ignore({ ynabTransactionId: 'ynab-9' })],
      });
      expect(isIgnored(pend, 'acct-7103', '30000000799|2026-09-06', 0, 'ynab-9')).toBe(true);
      expect(isIgnored(pend, 'acct-7103', '30000000799|2026-09-06', 0, 'ynab-other')).toBe(false);
      // …and never suppresses the same bank row offered as NEW (the YNAB row is gone).
      expect(isIgnored(pend, 'acct-7103', '30000000799|2026-09-06', 0)).toBe(false);
    });

    it('answers false on the empty lookup', () => {
      expect(isIgnored(EMPTY_DECISION_LOOKUP, 'acct-7103', '30000000799|2026-09-06', 0)).toBe(
        false
      );
    });
  });

  describe('upsertIgnore / removeIgnore', () => {
    it('adds an ignore without touching reconciliations', () => {
      const next = upsertIgnore(store([decision()]), ignore());
      expect(next.decisions).toEqual([decision()]);
      expect(next.ignored).toEqual([ignore()]);
    });

    it('replaces the entry for the same slot instead of duplicating it', () => {
      const once = upsertIgnore(store(), ignore());
      const twice = upsertIgnore(once, ignore({ at: '2026-10-01T00:00:00.000Z' }));
      expect(twice.ignored).toEqual([ignore({ at: '2026-10-01T00:00:00.000Z' })]);
    });

    it('removes exactly the named slot', () => {
      const other = ignore({ providerKey: 'x|2026-09-01', bankAmount: -5000 });
      const both = upsertIgnore(upsertIgnore(store(), ignore()), other);
      expect(removeIgnore(both, ignore()).ignored).toEqual([other]);
    });

    it('upsertDecision keeps the ignores it was handed', () => {
      const withIgnore = upsertIgnore(store(), ignore());
      expect(upsertDecision(withIgnore, decision()).ignored).toEqual([ignore()]);
    });
  });

  describe('pruneDecisions', () => {
    it('prunes stale ignores with the same retention as reconciliations', () => {
      const now = Date.parse('2027-12-01T00:00:00.000Z');
      const fresh = ignore({ providerKey: 'fresh|2027-11-01', at: '2027-11-01T00:00:00.000Z' });
      const pruned = pruneDecisions(
        upsertIgnore(upsertIgnore(store(), ignore()), fresh),
        DEFAULT_DECISION_MAX_AGE_MS,
        now
      );
      expect(pruned.ignored).toEqual([fresh]);
    });
  });

  describe('ignoresForSession', () => {
    const session = (over: Partial<SyncSession> = {}) => ({
      ynabAccountId: 'acct-7103',
      newTransactions: [],
      pendingUpdates: [],
      ...over,
    });
    const fee = tx({
      identifier: '30000000799',
      date: '2026-09-06',
      amount: 0,
      description: 'דמי כרטיס בנק הפועלים מסטר',
    });

    it('records a SKIPPED new row', () => {
      const drafts = ignoresForSession(
        session({ newTransactions: [candidateRow({ provider: fee, reviewStatus: 'skipped' })] }),
        providerKey,
        toMilliunits
      );
      expect(drafts).toEqual([
        {
          ynabAccountId: 'acct-7103',
          providerKey: '30000000799|2026-09-06',
          bankAmount: 0,
          description: 'דמי כרטיס בנק הפועלים מסטר',
        },
      ]);
    });

    it('records a SKIPPED pending row against its YNAB row', () => {
      const drafts = ignoresForSession(
        session({
          pendingUpdates: [
            pendingRow({
              provider: fee,
              reviewStatus: 'skipped',
              ynabTransaction: { ...pendingRow().ynabTransaction, id: 'ynab-9' },
            }),
          ],
        }),
        providerKey,
        toMilliunits
      );
      expect(drafts).toEqual([expect.objectContaining({ ynabTransactionId: 'ynab-9' })]);
    });

    it('records nothing for pending, approved or imported rows — only a Skip is an ignore', () => {
      const rows = (['pending', 'approved', 'imported'] as const).map((reviewStatus) =>
        candidateRow({ provider: fee, reviewStatus })
      );
      expect(
        ignoresForSession(session({ newTransactions: rows }), providerKey, toMilliunits)
      ).toEqual([]);
    });

    it('records a row the import marked skipped as a YNAB duplicate, saying why', () => {
      // YNAB keeps the import id of a transaction deleted in YNAB, so this row would come back as
      // new on every sync and be refused again: recorded, it waits under "Ignored" instead.
      const dup = candidateRow({ provider: fee, reviewStatus: 'skipped', duplicateImportId: true });
      expect(
        ignoresForSession(session({ newTransactions: [dup] }), providerKey, toMilliunits)
      ).toEqual([
        {
          ynabAccountId: 'acct-7103',
          providerKey: '30000000799|2026-09-06',
          bankAmount: 0,
          description: 'דמי כרטיס בנק הפועלים מסטר',
          reason: 'duplicate_import_id',
        },
      ]);
    });

    it('gives a user Skip no reason', () => {
      const skipped = candidateRow({ provider: fee, reviewStatus: 'skipped' });
      const [draft] = ignoresForSession(
        session({ newTransactions: [skipped] }),
        providerKey,
        toMilliunits
      );
      expect(draft).not.toHaveProperty('reason');
    });
  });

  describe('ignoreReason', () => {
    const lookup = buildDecisionLookup({
      ...store(),
      ignored: [
        ignore({ reason: 'duplicate_import_id' }),
        ignore({ providerKey: 'user|2026-09-07', bankAmount: -5000 }),
      ],
    });

    it('names the reason an ignore was recorded with', () => {
      expect(ignoreReason(lookup, 'acct-7103', '30000000799|2026-09-06', 0)).toBe(
        'duplicate_import_id'
      );
    });

    it('is undefined for a user Skip, a row that is not ignored, and the empty lookup', () => {
      expect(ignoreReason(lookup, 'acct-7103', 'user|2026-09-07', -5000)).toBeUndefined();
      expect(ignoreReason(lookup, 'acct-7103', 'other|2026-09-07', -5000)).toBeUndefined();
      expect(
        ignoreReason(EMPTY_DECISION_LOOKUP, 'acct-7103', '30000000799|2026-09-06', 0)
      ).toBeUndefined();
    });
  });

  describe('file round-trip', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'sync-ignores-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
      jest.restoreAllMocks();
    });

    it('persists ignores beside reconciliations, under the SAME schema (a bump would drop the ledger)', async () => {
      await updateDecisionStore(() => upsertIgnore(store([decision()]), ignore()), dir);
      const loaded = await loadDecisionStore(dir);
      expect(loaded.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
      expect(loaded.decisions).toEqual([decision()]);
      expect(loaded.ignored).toEqual([ignore()]);
    });

    it('drops a malformed ignore entry on read', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {}); // it is reported
      await writeFile(
        path.join(dir, 'sync-decisions.json'),
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [],
          ignored: [ignore(), { providerKey: 'no-account' }, ignore({ bankAmount: 1.5 })],
        }),
        'utf-8'
      );
      expect((await loadDecisionStore(dir)).ignored).toEqual([ignore()]);
    });

    it("keeps an ignore's reason on read, so a write never sets the ledger aside for it", async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      const withReason = ignore({ reason: 'duplicate_import_id' });
      await updateDecisionStore(() => upsertIgnore(store(), withReason), dir);

      expect((await loadDecisionStore(dir)).ignored).toEqual([withReason]);
      expect(errors).not.toHaveBeenCalled();
    });

    it('drops a reason this build does not know, keeping the ignore itself', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {}); // it is reported
      await writeFile(
        path.join(dir, 'sync-decisions.json'),
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [],
          ignored: [{ ...ignore(), reason: 'something-newer' }],
        }),
        'utf-8'
      );
      expect((await loadDecisionStore(dir)).ignored).toEqual([ignore()]);
    });

    it('writes no `ignored` key while there are none (the file stays as it was)', async () => {
      await updateDecisionStore(() => store([decision()]), dir);
      const raw = JSON.parse(
        await readFile(path.join(dir, 'sync-decisions.json'), 'utf-8')
      ) as Record<string, unknown>;
      expect('ignored' in raw).toBe(false);
    });
  });
});
