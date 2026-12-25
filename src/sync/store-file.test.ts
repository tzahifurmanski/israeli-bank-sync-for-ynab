import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import {
  BACKUP_DIR,
  DAILY_SNAPSHOTS_KEPT,
  lookAtStoreFile,
  updateStoreFile,
  type KeptCopy,
  type Usable,
} from './store-file.js';
import { recordsLoggedBy } from './test-support/index.js';
import { listBackups, putUnreadable } from './test-support/store-files.js';

interface Doc {
  rows: unknown[];
}

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'ibs-store-file-'));
  file = path.join(dir, 'ledger.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

const backups = () => listBackups(dir);
const backup = (name: string) => readFile(path.join(dir, BACKUP_DIR, name), 'utf-8');
const onDisk = async () => JSON.parse(await readFile(file, 'utf-8')) as unknown;
const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => undefined);
const logged = (spy: ReturnType<typeof quiet>) =>
  spy.mock.calls.map((call) => String(call[0])).join('\n');

/** Noon UTC on a given day: the same calendar day in Israel, whatever the season. */
const noon = (ymd: string): number => Date.parse(`${ymd}T12:00:00.000Z`);
const NOW = Date.parse('2026-03-14T09:08:07.006Z');
const STAMP = '2026-03-14T09-08-07-006Z';

/**
 * A stand-in for a store's own check: an object with a `rows` array. Rows that are not
 * strings are dropped, and reported, the way the ledger drops a malformed entry.
 */
function validate(parsed: unknown): Usable<Doc> {
  const rows = (parsed as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return { ok: false, reason: 'it has no rows array' };
  const kept = rows.filter((row) => typeof row === 'string');
  return {
    ok: true,
    value: { rows: kept },
    ...(kept.length < rows.length
      ? { dropped: `${rows.length - kept.length} malformed row(s)` }
      : {}),
  };
}

const empty = (): Doc => ({ rows: [] });
const look = () => lookAtStoreFile(file, validate, 'This run goes without it.');
/** Replace the store with `doc`, through the only door there is. */
const write = (doc: Doc, now: number = NOW) =>
  updateStoreFile(file, validate, empty, () => doc, now);
/** Append a row: a real read-modify-write. */
const append = (row: string, now: number = NOW) =>
  updateStoreFile(file, validate, empty, (store) => ({ rows: [...store.rows, row] }), now);

describe('lookAtStoreFile', () => {
  it('returns null for a missing file, and says nothing', async () => {
    const error = quiet();

    expect(await look()).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it('returns the validated document', async () => {
    await writeFile(file, '{"rows":["a","b"]}', 'utf-8');

    expect(await look()).toEqual({ rows: ['a', 'b'] });
  });

  it.each([
    ['not JSON', '{ "rows": ["a",', 'it is not valid JSON'],
    ['not a store', '{"rows":"nope"}', 'it has no rows array'],
  ])('returns null for a file that is %s, says why, and leaves it alone', async (_n, text, why) => {
    const error = quiet();
    await writeFile(file, text, 'utf-8');

    expect(await look()).toBeNull();

    expect(logged(error)).toContain('ledger.json');
    expect(logged(error)).toContain(why);
    expect(logged(error)).toContain('This run goes without it.');
    expect(await readFile(file, 'utf-8')).toBe(text);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('returns null for a file that is there and cannot be read, and says so', async () => {
    const error = quiet();
    await putUnreadable(file);

    expect(await look()).toBeNull();
    expect(logged(error)).toContain('could not read ledger.json');
  });

  it('returns what it can use of a file with a malformed part, and names the part', async () => {
    const error = quiet();
    const text = '{"rows":["a",42]}';
    await writeFile(file, text, 'utf-8');

    expect(await look()).toEqual({ rows: ['a'] });

    expect(logged(error)).toContain('1 malformed row(s)');
    expect(await readFile(file, 'utf-8')).toBe(text);
    expect(await backups()).toEqual([]);
  });
});

describe('updateStoreFile: load, update, write', () => {
  it('starts from the empty store when there is no file, and writes the result', async () => {
    expect(await append('a')).toEqual({ rows: ['a'] });

    expect(await onDisk()).toEqual({ rows: ['a'] });
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('hands the stored document to the update and writes what it returns', async () => {
    await writeFile(file, '{"rows":["a"]}', 'utf-8');

    await append('b');

    expect(await onDisk()).toEqual({ rows: ['a', 'b'] });
  });

  it('writes nothing, and creates nothing, when the update returns the store it was given', async () => {
    const result = await updateStoreFile(file, validate, empty, (store) => store, NOW);

    expect(result).toEqual({ rows: [] });
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('updateStoreFile: a file that cannot be used is never overwritten', () => {
  const SET_ASIDE = `ledger.set-aside-${STAMP}.json`;

  it.each([
    [
      'not JSON',
      '{ "rows": ["a", "b"],  // the owner’s hand edit, with a typo\n',
      'it is not valid JSON',
    ],
    ['not a store', '{"rows":"not an array"}', 'it has no rows array'],
  ])(
    'moves a file that is %s aside, byte for byte, then writes the new one',
    async (_n, text, why) => {
      const error = quiet();
      await writeFile(file, text, 'utf-8');

      await append('new');

      expect(await backups()).toEqual([SET_ASIDE]);
      expect(await backup(SET_ASIDE)).toBe(text);
      expect(await onDisk()).toEqual({ rows: ['new'] });
      expect(logged(error)).toContain(SET_ASIDE);
      expect(logged(error)).toContain(why);
    }
  );

  it('does not move it when there is nothing to write', async () => {
    const text = '{ not json';
    await writeFile(file, text, 'utf-8');

    await updateStoreFile(file, validate, empty, (store) => store, NOW);

    // No write is coming, so nothing threatens the file: it stays where the owner can see it,
    // and the reader keeps reporting it.
    expect(await readFile(file, 'utf-8')).toBe(text);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('THROWS for a file that is there and cannot be read, before the update runs', async () => {
    await putUnreadable(file);
    const update = jest.fn((store: Doc) => ({ rows: [...store.rows, 'new'] }));

    await expect(updateStoreFile(file, validate, empty, update, NOW)).rejects.toThrow(
      /ledger\.json/
    );

    // Not replaced and not moved: an unreadable file may be perfectly good.
    expect(update).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('FAILS, and leaves the file in place, when it cannot be moved aside', async () => {
    quiet();
    const text = '{ not json';
    await writeFile(file, text, 'utf-8');
    // A FILE where the backup directory should be: nothing can be put there.
    await writeFile(path.join(dir, BACKUP_DIR), 'in the way', 'utf-8');

    await expect(append('new')).rejects.toThrow();

    // Writing anyway would have destroyed the only copy.
    expect(await readFile(file, 'utf-8')).toBe(text);
  });

  it('never overwrites an earlier set-aside copy, even within the same millisecond', async () => {
    quiet();
    await writeFile(file, 'first broken file', 'utf-8');
    await append('a');
    await writeFile(file, 'second broken file', 'utf-8');

    await append('b'); // the same `now`

    expect(await backups()).toEqual([`ledger.set-aside-${STAMP}-1.json`, SET_ASIDE]);
    expect(await backup(SET_ASIDE)).toBe('first broken file');
    expect(await backup(`ledger.set-aside-${STAMP}-1.json`)).toBe('second broken file');
  });

  it('keeps the set-aside copy and the backup directory owner-only', async () => {
    quiet();
    await writeFile(file, '{ not json', { encoding: 'utf-8', mode: 0o644 });

    await append('new');

    expect((await stat(path.join(dir, BACKUP_DIR, SET_ASIDE))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(dir, BACKUP_DIR))).mode & 0o777).toBe(0o700);
  });
});

describe('updateStoreFile: a usable file that would lose something on the way through', () => {
  const COPY = `ledger.before-drop-${STAMP}.json`;
  const WITH_BAD_ROW = '{"rows":["a",42]}';

  it('copies the file aside before writing the document without the dropped part', async () => {
    const error = quiet();
    await writeFile(file, WITH_BAD_ROW, 'utf-8');

    await append('b');

    expect(await backup(COPY)).toBe(WITH_BAD_ROW);
    expect(await onDisk()).toEqual({ rows: ['a', 'b'] });
    expect(logged(error)).toContain('1 malformed row(s)');
    expect(logged(error)).toContain(COPY);
  });

  it('makes no copy when nothing is written', async () => {
    await writeFile(file, WITH_BAD_ROW, 'utf-8');

    await updateStoreFile(file, validate, empty, (store) => store, NOW);

    expect(await backups()).toEqual([]);
    expect(await readFile(file, 'utf-8')).toBe(WITH_BAD_ROW);
  });

  it('makes no copy of a file with nothing to lose', async () => {
    await writeFile(file, '{"rows":["a"]}', 'utf-8');

    await append('b');

    // Only the day's snapshot, which every first write of a day takes.
    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
  });
});

describe('updateStoreFile: tells its caller about every copy it kept (DECISIONS #134)', () => {
  /** `append`, with a listener that records what it is told. */
  const appendAndListen = async (row: string) => {
    const kept: KeptCopy[] = [];
    await updateStoreFile(
      file,
      validate,
      empty,
      (store) => ({ rows: [...store.rows, row] }),
      NOW,
      (copy) => kept.push(copy)
    );
    return kept;
  };

  it('names the set-aside copy of a file it could not use, where the copy really is', async () => {
    quiet();
    await writeFile(file, '{ not json', 'utf-8');

    const kept = await appendAndListen('new');

    expect(kept).toEqual([
      { kind: 'set-aside', path: path.join(dir, BACKUP_DIR, `ledger.set-aside-${STAMP}.json`) },
    ]);
    expect(await readFile(kept[0]?.path ?? '', 'utf-8')).toBe('{ not json');
  });

  it('names the before-drop copy of a file that would lose a part', async () => {
    quiet();
    await writeFile(file, '{"rows":["a",42]}', 'utf-8');

    const kept = await appendAndListen('b');

    expect(kept).toEqual([
      {
        kind: 'before-drop',
        path: path.join(dir, BACKUP_DIR, `ledger.before-drop-${STAMP}.json`),
      },
    ]);
  });

  it('says nothing about the daily snapshot, a missing file or a usable one', async () => {
    expect(await appendAndListen('a')).toEqual([]); // no file yet
    expect(await appendAndListen('b')).toEqual([]); // a usable file: only the day's snapshot
    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
  });

  it('says nothing when nothing is written, whatever state the file is in', async () => {
    await writeFile(file, '{ not json', 'utf-8');
    const kept: KeptCopy[] = [];

    await updateStoreFile(
      file,
      validate,
      empty,
      (store) => store,
      NOW,
      (copy) => kept.push(copy)
    );

    expect(kept).toEqual([]);
  });
});

describe('updateStoreFile: one snapshot a day', () => {
  it('takes no snapshot when there was no file before the write', async () => {
    await write({ rows: ['a'] }, noon('2026-03-14'));

    expect(await backups()).toEqual([]);
  });

  it('keeps the document as it was BEFORE the first write of a day', async () => {
    await writeFile(file, '{"rows":["yesterday"]}', 'utf-8');

    await write({ rows: ['today'] }, noon('2026-03-14'));

    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
    expect(await backup('ledger.2026-03-14.json')).toBe('{"rows":["yesterday"]}');
    expect(await onDisk()).toEqual({ rows: ['today'] });
  });

  it('takes ONE snapshot a day: later writes that day leave it alone', async () => {
    await writeFile(file, '{"rows":["yesterday"]}', 'utf-8');

    await write({ rows: ['first'] }, noon('2026-03-14'));
    await write({ rows: ['second'] }, noon('2026-03-14') + 60_000);
    await write({ rows: ['third'] }, noon('2026-03-14') + 120_000);

    // A burst of writes cannot push the last good copy out: the day's snapshot is still the
    // state from before the burst.
    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
    expect(await backup('ledger.2026-03-14.json')).toBe('{"rows":["yesterday"]}');
  });

  it('takes a new snapshot on the next day, holding the previous day’s last state', async () => {
    await writeFile(file, '{"rows":["day 13"]}', 'utf-8');
    await write({ rows: ['day 14'] }, noon('2026-03-14'));

    await write({ rows: ['day 15'] }, noon('2026-03-15'));

    expect(await backups()).toEqual(['ledger.2026-03-14.json', 'ledger.2026-03-15.json']);
    expect(JSON.parse(await backup('ledger.2026-03-15.json'))).toEqual({ rows: ['day 14'] });
  });

  it('names the day by the Israel calendar, not by UTC', async () => {
    await writeFile(file, '{"rows":[]}', 'utf-8');

    // 22:30 UTC on 13 March is 00:30 on 14 March in Israel (UTC+2 in winter time).
    await write({ rows: ['a'] }, Date.parse('2026-03-13T22:30:00.000Z'));

    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
  });

  const DAYS = Array.from(
    { length: DAILY_SNAPSHOTS_KEPT + 3 },
    (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`
  );

  it(`keeps the newest ${DAILY_SNAPSHOTS_KEPT} daily snapshots and removes older ones`, async () => {
    await writeFile(file, '{"rows":[]}', 'utf-8');

    for (const day of DAYS) await write({ rows: [day] }, noon(day));

    expect(await backups()).toEqual(
      DAYS.slice(-DAILY_SNAPSHOTS_KEPT).map((day) => `ledger.${day}.json`)
    );
  });

  it('never removes a kept copy or another store’s snapshots while pruning', async () => {
    await mkdir(path.join(dir, BACKUP_DIR), { recursive: true });
    const keepers = [
      'ledger.before-drop-2026-01-01T00-00-00-000Z.json',
      'ledger.set-aside-2026-01-01T00-00-00-000Z.json',
      'ledger.example.2026-01-01.json',
      'other.2026-01-01.json',
    ];
    for (const name of keepers) await writeFile(path.join(dir, BACKUP_DIR, name), 'keep', 'utf-8');
    await writeFile(file, '{"rows":[]}', 'utf-8');

    for (const day of DAYS) await write({ rows: [day] }, noon(day));

    // The exact listing: the keepers, and the FULL count of daily snapshots beside them. A kept
    // copy must not be counted as one of the kept days either.
    expect(await backups()).toEqual(
      [...DAYS.slice(-DAILY_SNAPSHOTS_KEPT).map((day) => `ledger.${day}.json`), ...keepers].sort()
    );
  });

  it('keeps today’s snapshot when the clock was set back behind newer ones', async () => {
    await writeFile(file, '{"rows":[]}', 'utf-8');
    for (const day of DAYS.slice(-DAILY_SNAPSHOTS_KEPT)) await write({ rows: [day] }, noon(day));

    // Every snapshot on disk is dated later than "today".
    await write({ rows: ['back in January'] }, noon('2026-01-10'));

    expect(await backups()).toContain('ledger.2026-01-10.json');
    expect(await backups()).toHaveLength(DAILY_SNAPSHOTS_KEPT);
  });

  it('creates the snapshot owner-only (0600): it holds the same data as the store', async () => {
    await writeFile(file, '{"rows":[]}', { encoding: 'utf-8', mode: 0o644 });

    await write({ rows: ['a'] }, noon('2026-03-14'));

    const mode = (await stat(path.join(dir, BACKUP_DIR, 'ledger.2026-03-14.json'))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('leaves no temp file behind, in the store’s directory or the backup directory', async () => {
    await writeFile(file, '{"rows":[]}', 'utf-8');

    await write({ rows: ['a'] }, noon('2026-03-14'));

    expect((await readdir(dir)).sort()).toEqual([BACKUP_DIR, 'ledger.json']);
    expect(await backups()).toEqual(['ledger.2026-03-14.json']);
  });
});

describe('what the log keeps about a store', () => {
  it.each([
    ['cannot be used', '{"no":"rows"}', 'unusable'],
    ['holds a part it passes over', '{"rows":["a",1]}', 'entries'],
  ])('names a store that %s when it is read', async (_what, text, problem) => {
    quiet();
    await writeFile(file, text, 'utf-8');
    const records = await recordsLoggedBy(look);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'store.file_unusable',
      error: { code: 'STORE_FILE_UNUSABLE' },
      attrs: { file: 'ledger.json', problem },
    });
  });

  it.each([
    ['set aside', '{"no":"rows"}', 'set-aside'],
    ['copied first', '{"rows":["a",1]}', 'before-drop'],
  ])('says that the original was %s when it is written', async (_what, text, kept) => {
    quiet();
    await writeFile(file, text, 'utf-8');
    const records = await recordsLoggedBy(() => write({ rows: ['b'] }));
    expect(records.map((r) => [r.event, r.attrs?.kept])).toEqual([['store.file_unusable', kept]]);
  });

  it('has a warning, with its cause, for a daily copy that failed', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await writeFile(file, '{"rows":[]}', 'utf-8');
    await writeFile(path.join(dir, BACKUP_DIR), 'in the way', 'utf-8');
    const records = await recordsLoggedBy(() => write({ rows: ['a'] }));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'store.snapshot_failed',
      level: 'warn',
      error: { code: 'STORE_SNAPSHOT_FAILED' },
      attrs: { file: 'ledger.json' },
    });
  });
});

describe('updateStoreFile: a snapshot that cannot be taken', () => {
  it('does not stop the write of a usable store, and is logged as a warning', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await writeFile(file, '{"rows":[]}', 'utf-8');
    // A FILE where the backup directory should be: the snapshot cannot be written.
    await writeFile(path.join(dir, BACKUP_DIR), 'in the way', 'utf-8');

    await write({ rows: ['a'] }, noon('2026-03-14'));

    expect(await onDisk()).toEqual({ rows: ['a'] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(logged(warn)).toContain('could not snapshot ledger.json');
  });

  // A real permission error. Root writes through the mode bits, so this cannot run as root
  // (same guard as web/src/lib/accounts-config.test.ts).
  (process.getuid?.() === 0 ? it.skip : it)(
    'leaves no temp file when it fails part-way, and the write still goes ahead',
    async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      await writeFile(file, '{"rows":[]}', 'utf-8');
      const backupDir = path.join(dir, BACKUP_DIR);
      await mkdir(backupDir);
      await chmod(backupDir, 0o555); // listable, not writable: the copy fails

      try {
        await write({ rows: ['a'] }, noon('2026-03-14'));
      } finally {
        await chmod(backupDir, 0o755);
      }

      expect(await onDisk()).toEqual({ rows: ['a'] });
      expect(await backups()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  );
});

describe('updateStoreFile: strict mode refuses unusable files without moving or overwriting', () => {
  it.each([
    ['not JSON', '{ not json', 'it is not valid JSON'],
    ['not a store', '{"rows":"not an array"}', 'it has no rows array'],
  ])('throws on %s and leaves the file untouched with no backup', async (_n, text, why) => {
    await writeFile(file, text, 'utf-8');
    const update = jest.fn((store: Doc) => ({ rows: [...store.rows, 'new'] }));

    await expect(
      updateStoreFile(file, validate, empty, update, NOW, { strict: true })
    ).rejects.toThrow(why);

    expect(update).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe(text);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });
});
