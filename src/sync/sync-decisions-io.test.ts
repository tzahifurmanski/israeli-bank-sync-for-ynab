import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import {
  DECISIONS_FILE,
  loadDecisionLookup,
  loadDecisionStore,
  updateDecisionStore,
} from './sync-decisions-io.js';
import { BACKUP_DIR } from './store-file.js';
import {
  DECISION_SCHEMA_VERSION,
  emptyDecisionStore,
  isSettled,
  upsertDecision,
  type StoredDecision,
  type SyncDecision,
  type SyncDecisionStore,
} from './sync-decisions.js';
import { decisionStore, syncDecision } from './test-support/index.js';
import { listBackups } from './test-support/store-files.js';

/** This file's historical defaults — the `isSettled` literals below pin them. */
const decision = (over: Partial<SyncDecision> = {}): SyncDecision =>
  syncDecision({
    providerKey: 'tx-001',
    ynabTransactionId: 'ynab-001',
    at: '2026-09-01T00:00:00.000Z',
    ...over,
  });

const IGNORE = {
  ynabAccountId: 'acct-1',
  providerKey: '9001|2026-04-02',
  bankAmount: -42000,
  at: '2026-04-03T08:00:00.000Z',
};

describe('sync-decisions ledger file I/O', () => {
  let tmpDir: string;
  let ledgerFile: string;
  let error: jest.SpiedFunction<typeof console.error>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ynab-decisions-test-'));
    ledgerFile = path.join(tmpDir, DECISIONS_FILE);
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const writeRaw = (content: string) => writeFile(ledgerFile, content, 'utf-8');
  const raw = () => readFile(ledgerFile, 'utf-8');
  const logged = () => error.mock.calls.map((call) => String(call[0])).join('\n');
  /** Replace the ledger with `store`: the only way to put one on disk. */
  const put = (store: SyncDecisionStore, now?: number) =>
    updateDecisionStore(() => store, tmpDir, now);
  /** What a capture does: fold one decision into whatever is there. */
  const capture = (ynabTransactionId: string, now?: number) =>
    updateDecisionStore(
      (store) =>
        upsertDecision(store, decision({ ynabTransactionId, providerKey: ynabTransactionId })),
      tmpDir,
      now
    );

  describe('loadDecisionStore (looking only)', () => {
    it('returns the empty store when the file is missing — silently (ENOENT is routine)', async () => {
      expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());
      expect(error).not.toHaveBeenCalled();
    });

    it('returns the empty store for an unparseable file and says so ONCE', async () => {
      await writeRaw('{ not json');

      expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());

      expect(error).toHaveBeenCalledTimes(1);
      expect(logged()).toContain(DECISIONS_FILE);
    });

    it('returns the empty store for a file without a decisions array (never guesses a shape)', async () => {
      await writeRaw(JSON.stringify({ schemaVersion: DECISION_SCHEMA_VERSION, decisions: 'nope' }));

      expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());
    });

    it('returns the empty store for a NEWER schema version (a future shape is not guessed at)', async () => {
      await writeRaw(
        JSON.stringify({ schemaVersion: DECISION_SCHEMA_VERSION + 1, decisions: [decision()] })
      );

      expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());
    });

    // Was: "keeps schema-1 reconciliations". Schema 3 re-keyed `providerKey` to
    // `{identifier}|{date}` because a bare Hapoalim identifier names a recurring counterparty,
    // not a transaction — so an older entry's key describes no row this version can recognize.
    // Keeping it would be worse than dropping it: `isSettledWithOther` reads a
    // present-but-different key as "another bank row owns this YNAB row" and every pending tier
    // refuses the match, sending the row to `new` — a real duplicate in the budget.
    it.each([1, 2])('drops every entry of a schema-%i file', async (version) => {
      const rejected: StoredDecision = {
        ...decision({ ynabTransactionId: 'gone' }),
        outcome: 'rejected',
      };
      await writeRaw(
        JSON.stringify({
          schemaVersion: version,
          decisions: [decision({ ynabTransactionId: 'kept' }), rejected],
        })
      );

      const store = await loadDecisionStore(tmpDir);

      expect(store.schemaVersion).toBe(DECISION_SCHEMA_VERSION);
      expect(store.decisions).toEqual([]);
    });

    it('says which schema it found when it cannot key a file, so the empty ledger is not silent', async () => {
      // A MISSING schemaVersion lands here too (`?? 0`), which matters because this file is the
      // documented hand-edit escape hatch: a typo in that field empties the ledger for the run.
      await writeRaw(JSON.stringify({ decisions: [decision()] }));

      expect((await loadDecisionStore(tmpDir)).decisions).toEqual([]);

      expect(error).toHaveBeenCalledTimes(1);
      expect(logged()).toContain(`this build writes ${DECISION_SCHEMA_VERSION}`);
    });

    it('loadDecisionLookup builds the runtime index: a written pair is settled', async () => {
      await put(decisionStore([decision()]));

      const lookup = await loadDecisionLookup(tmpDir);

      expect(isSettled(lookup, 'ynab-001', 'tx-001', 0)).toBe(true);
      expect(isSettled(lookup, 'ynab-001', 'other', 0)).toBe(false);
    });
  });

  describe('updateDecisionStore (changing the ledger)', () => {
    it('round-trips through loadDecisionStore, stamps the current schema version, and leaves no temp file behind', async () => {
      const written = await put({ ...decisionStore([decision()]), schemaVersion: 1 });

      expect(written).toEqual(decisionStore([decision()]));
      expect(await loadDecisionStore(tmpDir)).toEqual(decisionStore([decision()]));
      expect(await readdir(tmpDir)).toEqual([DECISIONS_FILE]);
      expect(await raw()).toContain('\n  '); // pretty-printed: the file is the escape hatch
    });

    it('hands the update the ledger on disk', async () => {
      await capture('first');

      await capture('second');

      expect((await loadDecisionStore(tmpDir)).decisions.map((d) => d.ynabTransactionId)).toEqual([
        'first',
        'second',
      ]);
    });

    it('writes nothing when the update returns the store it was given', async () => {
      await updateDecisionStore((store) => store, tmpDir);

      expect(await readdir(tmpDir)).toEqual([]);
    });

    it('treats a missing decisions array as empty', async () => {
      await put({ schemaVersion: DECISION_SCHEMA_VERSION } as unknown as SyncDecisionStore);

      expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());
    });

    it('two concurrent writers both resolve and the file is intact (atomic per-call temp names)', async () => {
      await Promise.all([
        put(decisionStore([decision({ ynabTransactionId: 'a' })])),
        put(decisionStore([decision({ ynabTransactionId: 'b' })])),
      ]);

      const store = await loadDecisionStore(tmpDir);
      expect(store.decisions).toHaveLength(1);
      expect(['a', 'b']).toContain(store.decisions[0]?.ynabTransactionId);
      expect((await readdir(tmpDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });
  });

  // Until then every loader fell back to an empty store, and the next capture wrote
  // that empty store over the only copy of the ledger. Its ignores exist nowhere else.
  describe('a ledger that cannot be used is never overwritten', () => {
    const now = Date.parse('2026-03-14T09:08:07.006Z');
    const SET_ASIDE = 'sync-decisions.set-aside-2026-03-14T09-08-07-006Z.json';

    const UNUSABLE: Array<[string, string]> = [
      [
        'not JSON (a hand edit with a typo)',
        '{ "schemaVersion": 3, "decisions": [ {"providerKey": "a|2026-09-01", ] }',
      ],
      [
        'without a decisions array',
        JSON.stringify({ schemaVersion: DECISION_SCHEMA_VERSION, decisions: 'nope' }),
      ],
      ['from an older schema', JSON.stringify({ schemaVersion: 2, decisions: [decision()] })],
      [
        'from a newer schema',
        JSON.stringify({ schemaVersion: DECISION_SCHEMA_VERSION + 1, decisions: [decision()] }),
      ],
      ['missing its schemaVersion', JSON.stringify({ decisions: [decision()] })],
    ];

    it.each(UNUSABLE)(
      'looking at a ledger %s leaves it exactly as it is',
      async (_name, original) => {
        await writeRaw(original);

        expect(await loadDecisionStore(tmpDir)).toEqual(emptyDecisionStore());

        expect(await raw()).toBe(original);
        expect(await readdir(tmpDir)).toEqual([DECISIONS_FILE]);
      }
    );

    it.each(UNUSABLE)(
      'a capture on top of a ledger %s moves it aside, byte for byte, and starts a new one',
      async (_name, original) => {
        await writeRaw(original);

        await capture('new', now);

        expect(await listBackups(tmpDir)).toEqual([SET_ASIDE]);
        expect(await readFile(path.join(tmpDir, BACKUP_DIR, SET_ASIDE), 'utf-8')).toBe(original);
        expect((await loadDecisionStore(tmpDir)).decisions.map((d) => d.ynabTransactionId)).toEqual(
          ['new']
        );
        expect(logged()).toContain(SET_ASIDE);
      }
    );

    it('an update with nothing to change leaves an unusable ledger where it is', async () => {
      const original = '{ not json';
      await writeRaw(original);

      await updateDecisionStore((store) => store, tmpDir, now);

      expect(await raw()).toBe(original);
      expect(await readdir(tmpDir)).toEqual([DECISIONS_FILE]);
    });
  });

  // The quieter loss: the file is a valid ledger, and one part of it is not. That part is left
  // out on load, and the next write used to persist the ledger without it, saying nothing.
  describe('a ledger with a part this build would drop', () => {
    const now = Date.parse('2026-03-14T09:08:07.006Z');
    const COPY = 'sync-decisions.before-drop-2026-03-14T09-08-07-006Z.json';

    const LOSSY: Array<[string, string, string]> = [
      [
        'an ignore whose amount a hand edit turned into text',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision()],
          ignored: [IGNORE, { ...IGNORE, providerKey: 'damaged', bankAmount: '-42000' }],
        }),
        '1 malformed ignore',
      ],
      [
        'a decision with no YNAB id',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision(), { ynabAccountId: 'acct-1', providerKey: 'orphan' }],
        }),
        '1 malformed decision',
      ],
      [
        'the `ignored` key mistyped as `ignore`',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision()],
          ignore: [IGNORE],
        }),
        '1 unknown key ("ignore")',
      ],
      [
        'an `ignored` value that is not a list',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision()],
          ignored: { '0': IGNORE },
        }),
        'an `ignored` value that is not a list',
      ],
      // The quietest losses of all: the entry survives, one of its fields does not.
      [
        'a decision carrying a field this build does not know',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [
            decision(),
            { ...decision({ providerKey: 'noted' }), note: 'checked by hand' },
          ],
        }),
        '1 decision with a field this build does not keep',
      ],
      [
        'a decision whose bank amount is not an integer',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision(), { ...decision({ providerKey: 'fraction' }), bankAmount: -12.5 }],
        }),
        '1 decision with a field this build does not keep',
      ],
      [
        'an ignore carrying a field this build does not know',
        JSON.stringify({
          schemaVersion: DECISION_SCHEMA_VERSION,
          decisions: [decision()],
          ignored: [{ ...IGNORE, reason: 'duplicate of a transfer' }],
        }),
        '1 ignore with a field this build does not keep',
      ],
    ];

    it.each(LOSSY)(
      'looking at one with %s still loads the rest, and names the part',
      async (_n, original, part) => {
        await writeRaw(original);

        const store = await loadDecisionStore(tmpDir);

        expect(store.decisions).toContainEqual(decision());
        expect(logged()).toContain(part);
        expect(await raw()).toBe(original);
        expect(await listBackups(tmpDir)).toEqual([]);
      }
    );

    it.each(LOSSY)(
      'a capture on top of one with %s keeps a copy of the file first',
      async (_n, original, part) => {
        await writeRaw(original);

        await capture('new', now);

        const kept = await listBackups(tmpDir);
        expect(kept).toContain(COPY);
        expect(await readFile(path.join(tmpDir, BACKUP_DIR, COPY), 'utf-8')).toBe(original);
        expect(logged()).toContain(part);
        expect(logged()).toContain(COPY);
      }
    );

    it('a healthy ledger gets no such copy, and nothing is said', async () => {
      await put({ ...decisionStore([decision()]), ignored: [IGNORE] }, now - 60_000);

      await capture('new', now);

      expect((await listBackups(tmpDir)).filter((name) => name.includes('before-drop'))).toEqual(
        []
      );
      expect(error).not.toHaveBeenCalled();
    });
  });

  it('the first update of a day keeps the ledger as it stood: one snapshot a day', async () => {
    const now = Date.parse('2026-03-14T09:08:07.006Z');
    const yesterday = Date.parse('2026-03-13T10:00:00.000Z');
    await capture('a', yesterday);

    await capture('b', now);
    await capture('c', now + 1000);

    expect(await listBackups(tmpDir)).toEqual(['sync-decisions.2026-03-14.json']);
    const snapshot = JSON.parse(
      await readFile(path.join(tmpDir, BACKUP_DIR, 'sync-decisions.2026-03-14.json'), 'utf-8')
    ) as { decisions: StoredDecision[] };
    expect(snapshot.decisions.map((d) => d.ynabTransactionId)).toEqual(['a']);
  });
});
