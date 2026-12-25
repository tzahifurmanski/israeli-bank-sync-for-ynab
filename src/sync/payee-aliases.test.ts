import { mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import { BACKUP_DIR } from './store-file.js';
import { listBackups } from './test-support/store-files.js';
import { FIXTURES_DIR } from './test-support/config-files.js';
import {
  buildAliasLookup,
  lookupAlias,
  upsertAlias,
  loadAliasStore,
  updateLiveAliasStore,
  type PayeeAliasStore,
} from './payee-aliases.js';

// --- helpers ---

const store = (aliases: Record<string, string> = {}): PayeeAliasStore => ({ aliases });

// --- buildAliasLookup ---

describe('buildAliasLookup', () => {
  it('builds a normalized-description -> payee-name map (value keeps display case)', () => {
    const lookup = buildAliasLookup(store({ 'בי דראגסטורס': 'BE', 'Cafe Aroma': 'Aroma' }));
    expect(lookup.get('בי דראגסטורס')).toBe('BE');
    // key is normalized (lowercased/space-collapsed); value preserves display case
    expect(lookup.get('cafe aroma')).toBe('Aroma');
    expect(lookup.size).toBe(2);
  });

  it('skips blank keys and blank values', () => {
    const lookup = buildAliasLookup(store({ '': 'X', Y: '   ', Z: 'Zed' }));
    expect(lookup.size).toBe(1);
    expect(lookup.get('z')).toBe('Zed');
  });

  it('ignores trivial self-aliases (normalize(key) === normalize(value))', () => {
    // "ארומה -> ארומה" is documentation parity only; it must not become a runtime entry.
    const lookup = buildAliasLookup(store({ ארומה: 'ארומה', 'בי דראגסטורס': 'BE' }));
    expect(lookup.has('ארומה')).toBe(false);
    expect(lookup.size).toBe(1);
  });

  it('tolerates a missing aliases object', () => {
    expect(buildAliasLookup({} as PayeeAliasStore).size).toBe(0);
  });

  it('drops a poisoned Transfer : … entry, keeping the other entries in the same store', () => {
    const lookup = buildAliasLookup(
      store({
        'העברה בנקאית': 'Transfer : Checking - One Zero',
        'בי דראגסטורס': 'BE',
      })
    );
    expect(lookup.has('העברה בנקאית')).toBe(false);
    expect(lookup.get('בי דראגסטורס')).toBe('BE');
    expect(lookup.size).toBe(1);
  });

  it('does not over-block: a description merely containing "transfer" with an ordinary payee value is kept', () => {
    const lookup = buildAliasLookup(store({ 'wire transfer fee': 'Bank Fee' }));
    expect(lookup.get('wire transfer fee')).toBe('Bank Fee');
  });
});

// --- lookupAlias ---

describe('lookupAlias', () => {
  it('resolves a description to its preferred payee (normalized match)', () => {
    const lookup = buildAliasLookup(store({ 'בי דראגסטורס': 'BE' }));
    expect(lookupAlias('בי דראגסטורס', lookup)).toBe('BE');
  });

  it('is case- and whitespace-insensitive on the description', () => {
    const lookup = buildAliasLookup(store({ 'Foo Bar': 'Baz' }));
    expect(lookupAlias('  FOO   BAR ', lookup)).toBe('Baz');
  });

  it('returns null on a miss', () => {
    const lookup = buildAliasLookup(store({ 'בי דראגסטורס': 'BE' }));
    expect(lookupAlias('unknown shop', lookup)).toBeNull();
  });

  it('returns null for an empty lookup (the backward-compatible default)', () => {
    expect(lookupAlias('anything', new Map())).toBeNull();
  });
});

// --- upsertAlias ---

describe('upsertAlias', () => {
  it('adds a new alias and returns a NEW store (does not mutate the input)', () => {
    const before = store();
    const after = upsertAlias(before, 'בי דראגסטורס', 'BE');
    expect(after).not.toBe(before);
    expect(before.aliases).toEqual({}); // input untouched
    expect(after.aliases).toEqual({ 'בי דראגסטורס': 'BE' });
  });

  it('is idempotent: re-upserting the same pair returns the SAME ref (no-op)', () => {
    const s1 = upsertAlias(store(), 'בי דראגסטורס', 'BE');
    const s2 = upsertAlias(s1, 'בי דראגסטורס', 'BE');
    expect(s2).toBe(s1); // same ref → the import route's change-counter stays accurate
  });

  it('skips a trivial rename (normalize(desc) === normalize(payee)) → same ref', () => {
    const s = store({ a: 'A' });
    expect(upsertAlias(s, 'ארומה', 'ארומה')).toBe(s);
  });

  it('skips a blank payee or blank description → same ref', () => {
    const s = store({ a: 'A' });
    expect(upsertAlias(s, 'desc', '   ')).toBe(s);
    expect(upsertAlias(s, '   ', 'payee')).toBe(s);
  });

  it('collapses two raw descriptions sharing a normalized key into one entry', () => {
    const s = store({ 'Cafe Aroma': 'Aroma' });
    const after = upsertAlias(s, 'CAFE  AROMA', 'Aroma Coffee');
    // one entry per normalized key; latest raw key + value win
    const entries = Object.entries(after.aliases);
    expect(entries).toHaveLength(1);
    expect(after.aliases['CAFE  AROMA']).toBe('Aroma Coffee');
  });

  it('updates the value when the same description maps to a new payee', () => {
    const s = upsertAlias(store(), 'desc', 'Old');
    const after = upsertAlias(s, 'desc', 'New');
    expect(after).not.toBe(s);
    expect(after.aliases).toEqual({ desc: 'New' });
  });

  it('refuses a "Transfer : …" value (a transfer label, not a payee) → same ref, no write', () => {
    const s = store({ a: 'A' });
    expect(upsertAlias(s, 'Some bank transfer memo', 'Transfer : Checking - One Zero')).toBe(s);
  });

  it('still allows an ordinary payee that merely contains "transfer" (no over-blocking)', () => {
    const before = store();
    const after = upsertAlias(before, 'wire transfer fee', 'Transferwise');
    expect(after).not.toBe(before);
    expect(after.aliases).toEqual({ 'wire transfer fee': 'Transferwise' });
  });
});

// --- file I/O: load (merge), loadLive, write ---

describe('alias store file I/O', () => {
  let tmpDir: string;
  let error: jest.SpiedFunction<typeof console.error>;

  const LIVE = 'payee-aliases.json';
  const SEED = 'payee-aliases.example.json';
  const NOW = Date.parse('2026-03-14T09:08:07.006Z');
  const STAMP = '2026-03-14T09-08-07-006Z';

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ynab-aliases-test-'));
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const writeRaw = (file: string, content: string) =>
    writeFile(path.join(tmpDir, file), content, 'utf-8');
  const liveOnDisk = async () =>
    JSON.parse(await readFile(path.join(tmpDir, LIVE), 'utf-8')) as unknown;
  const logged = () => error.mock.calls.map((call) => String(call[0])).join('\n');
  /** What a capture does: learn one alias on top of whatever is there. */
  const learn = (description: string, payeeName: string, now: number = NOW) =>
    updateLiveAliasStore((live) => upsertAlias(live, description, payeeName), tmpDir, now);

  describe('loadAliasStore (looking only)', () => {
    it('returns {aliases:{}} when neither file exists (never throws), and says nothing', async () => {
      expect(await loadAliasStore(tmpDir)).toEqual({ aliases: {} });
      expect(error).not.toHaveBeenCalled();
    });

    it('never reads the example template: with no live file there are no aliases', async () => {
      await writeRaw(SEED, JSON.stringify(store({ seed: 'Seed' })));
      expect((await loadAliasStore(tmpDir)).aliases).toEqual({});
    });

    it('reads the live file when no example exists', async () => {
      await writeRaw(LIVE, JSON.stringify(store({ live: 'Live' })));
      expect((await loadAliasStore(tmpDir)).aliases).toEqual({ live: 'Live' });
    });

    it('the live file is the whole truth: an example beside it adds nothing', async () => {
      await writeRaw(SEED, JSON.stringify(store({ a: 'A', shared: 'fromExample' })));
      await writeRaw(LIVE, JSON.stringify(store({ b: 'B', shared: 'fromLive' })));
      expect((await loadAliasStore(tmpDir)).aliases).toEqual({ b: 'B', shared: 'fromLive' });
    });

    it('treats an unparseable live file as empty, and says which file', async () => {
      await writeRaw(LIVE, 'not json {');

      expect((await loadAliasStore(tmpDir)).aliases).toEqual({});

      // Silently applying no aliases looked exactly like having none.
      expect(error).toHaveBeenCalledTimes(1);
      expect(logged()).toContain(LIVE);
    });

    it('never touches the example template, even a broken one', async () => {
      await writeRaw(SEED, 'not json {');
      await writeRaw(LIVE, JSON.stringify(store({ live: 'Live' })));

      expect((await loadAliasStore(tmpDir)).aliases).toEqual({ live: 'Live' });
      expect(error).not.toHaveBeenCalled();
    });

    it('leaves out an alias whose value is not text, and says so (it used to crash the worker)', async () => {
      await writeRaw(LIVE, '{ "aliases": { "good": "Good", "bad": 42, "worse": null } }');

      const loaded = await loadAliasStore(tmpDir);

      expect(loaded.aliases).toEqual({ good: 'Good' });
      expect(() => buildAliasLookup(loaded)).not.toThrow();
      expect(logged()).toContain('2 alias(es) whose value is not text');
    });
  });

  describe('updateLiveAliasStore (changing the live file)', () => {
    it('writes the live file only, without $schema, and returns what it wrote', async () => {
      const written = await updateLiveAliasStore(
        () => ({ $schema: './payee-aliases.schema.json', aliases: { x: 'X' } }),
        tmpDir
      );

      expect(written).toEqual({ aliases: { x: 'X' } });
      expect(await liveOnDisk()).toEqual({ aliases: { x: 'X' } });
      expect(await readdir(tmpDir)).toEqual([LIVE]);
    });

    it('hands the update the LIVE aliases only, never the seed', async () => {
      await writeRaw(SEED, JSON.stringify(store({ seed: 'Seed' })));
      await writeRaw(LIVE, JSON.stringify(store({ live: 'Live' })));

      await learn('Cafe Aroma', 'Aroma');

      // The seed is not copied into the live file.
      expect(await liveOnDisk()).toEqual({ aliases: { live: 'Live', 'Cafe Aroma': 'Aroma' } });
    });

    it('writes nothing when the update returns the store it was given', async () => {
      await updateLiveAliasStore((live) => live, tmpDir);

      expect(await readdir(tmpDir)).toEqual([]);
    });

    it('creates the config dir if missing', async () => {
      const sub = path.join(tmpDir, 'nested', 'config');

      await updateLiveAliasStore(() => store({ x: 'X' }), sub);

      expect((await loadAliasStore(sub)).aliases).toEqual({ x: 'X' });
    });
  });

  // `captureAliases` loaded the live file, treated one it could not parse as "no
  // aliases", and wrote the new alias over it. Learned aliases exist nowhere else.
  describe('a live alias file that cannot be used is never overwritten', () => {
    const SET_ASIDE = `payee-aliases.set-aside-${STAMP}.json`;

    const UNUSABLE: Array<[string, string]> = [
      ['not JSON (a hand edit with a trailing comma)', '{ "aliases": { "בי דראגסטורס": "BE", } }'],
      ['without an aliases object', '{ "aliases": null }'],
      ['with a list where the aliases object should be', '{ "aliases": ["BE"] }'],
    ];

    it.each(UNUSABLE)(
      'looking at a live file %s leaves it exactly as it is',
      async (_name, original) => {
        await writeRaw(LIVE, original);

        expect(await loadAliasStore(tmpDir)).toEqual({ aliases: {} });

        expect(await readFile(path.join(tmpDir, LIVE), 'utf-8')).toBe(original);
        expect(await readdir(tmpDir)).toEqual([LIVE]);
      }
    );

    it.each(UNUSABLE)(
      'learning an alias on top of a live file %s moves it aside, byte for byte',
      async (_name, original) => {
        await writeRaw(LIVE, original);

        await learn('Cafe Aroma', 'Aroma');

        expect(await listBackups(tmpDir)).toEqual([SET_ASIDE]);
        expect(await readFile(path.join(tmpDir, BACKUP_DIR, SET_ASIDE), 'utf-8')).toBe(original);
        expect(await liveOnDisk()).toEqual({ aliases: { 'Cafe Aroma': 'Aroma' } });
        expect(logged()).toContain(SET_ASIDE);
      }
    );

    it('learning an alias on top of a file with a part it would drop keeps a copy first', async () => {
      const original = '{ "aliases": { "good": "Good", "bad": 42 }, "note": "mine" }';
      await writeRaw(LIVE, original);

      await learn('Cafe Aroma', 'Aroma');

      const COPY = `payee-aliases.before-drop-${STAMP}.json`;
      expect(await listBackups(tmpDir)).toContain(COPY);
      expect(await readFile(path.join(tmpDir, BACKUP_DIR, COPY), 'utf-8')).toBe(original);
      expect(await liveOnDisk()).toEqual({ aliases: { good: 'Good', 'Cafe Aroma': 'Aroma' } });
      expect(logged()).toContain('1 alias(es) whose value is not text');
      expect(logged()).toContain('1 unknown key(s) beside `aliases`');
      expect(logged()).not.toContain('note'); // a key put at the wrong level can be a payee
    });

    it('a `$schema` line in the live file is not a loss: no copy, nothing said', async () => {
      await writeRaw(LIVE, '{ "$schema": "./payee-aliases.schema.json", "aliases": { "a": "A" } }');

      await learn('Cafe Aroma', 'Aroma');

      expect((await listBackups(tmpDir)).filter((name) => name.includes('before-drop'))).toEqual(
        []
      );
      expect(error).not.toHaveBeenCalled();
    });
  });

  it('the first update of a day keeps the aliases as they stood: one snapshot a day', async () => {
    const yesterday = Date.parse('2026-03-13T10:00:00.000Z');
    await learn('shop one', 'First', yesterday);

    await learn('shop two', 'Second');
    await learn('shop three', 'Third', NOW + 1000);

    expect(await listBackups(tmpDir)).toEqual(['payee-aliases.2026-03-14.json']);
    const snapshot = JSON.parse(
      await readFile(path.join(tmpDir, BACKUP_DIR, 'payee-aliases.2026-03-14.json'), 'utf-8')
    ) as PayeeAliasStore;
    expect(snapshot).toEqual({ aliases: { 'shop one': 'First' } });
  });
});

// --- the alias fixture (the mappings once hard-listed in CLAUDE.md) ---

describe('the payee-aliases fixture (test-support/fixtures/payee-aliases.json)', () => {
  // test:sync runs from the repo root, so FIXTURES_DIR resolves from process.cwd().
  const seedPath = path.join(FIXTURES_DIR, 'payee-aliases.json');

  it('parses and resolves a non-substring rename (בי דראגסטורס → BE)', async () => {
    const raw = JSON.parse(await readFile(seedPath, 'utf-8')) as PayeeAliasStore;
    const lookup = buildAliasLookup(raw);
    expect(lookupAlias('בי דראגסטורס', lookup)).toBe('BE');
    expect(lookupAlias('דקטלון', lookup)).toBe('Decathlon');
    expect(lookupAlias('חנות ילדים לדוגמה', lookup)).toBe('Sample Kids');
  });

  it('drops the trivial ארומה→ארומה entry at runtime (11 effective of 12 seeded)', async () => {
    const raw = JSON.parse(await readFile(seedPath, 'utf-8')) as PayeeAliasStore;
    const lookup = buildAliasLookup(raw);
    expect(lookupAlias('ארומה', lookup)).toBeNull();
    expect(lookup.size).toBe(11);
  });
});
