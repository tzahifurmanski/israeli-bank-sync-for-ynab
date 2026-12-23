// @vitest-environment node
/**
 * The session retention rule on a real disk (DECISIONS #125): `pruneFinishedSessions`
 * and `scheduleSessionPrune`, with only `@/lib/project-root` mocked (→ a fresh temp root per
 * test). The pure rule has its own table in `src/sync/session-retention.test.ts`; this file
 * proves the removal, the window, the sidecars, the refusals and the lock. Real timers.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordsLoggedBy, session } from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import type { SyncSession, SyncSessionStatus } from '@sync/types';
import { ApiError } from './api-errors';

const current = vi.hoisted(() => ({ root: '', rootThrows: false }));
vi.mock('@/lib/project-root', () => ({
  getProjectRoot: () => {
    if (current.rootThrows) throw new Error('no project root here');
    return current.root;
  },
}));

import {
  loadSession,
  mutateSession,
  pruneFinishedSessions,
  scheduleSessionPrune,
  whenSessionPruneSettled,
  __sessionPruneRunsForTests,
  SCHEMA_REFUSALS,
} from './session-store';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const daysAgo = (n: number): string => new Date(NOW - n * DAY).toISOString();

const dir = (): string => path.join(current.root, 'data', 'sessions');
const file = (id: string): string => path.join(dir(), `${id}.json`);
const onDisk = async (): Promise<string[]> =>
  (await readdir(dir()))
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -5))
    .sort();

let created = 0;
/** One session file: account `acct-a` unless said otherwise, created `created` days in order. */
async function put(
  id: string,
  status: SyncSessionStatus,
  over: Partial<SyncSession> = {}
): Promise<void> {
  created++;
  await writeJsonAtomic(
    file(id),
    session({
      id,
      ynabAccountId: 'acct-a',
      createdAt: new Date(Date.UTC(2026, 0, 1) + created * 60_000).toISOString(),
      status,
      ...over,
    })
  );
}

let warn: MockInstance<typeof console.warn>;
let error: MockInstance<typeof console.error>;

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'session-prune-'));
  current.rootThrows = false;
  created = 0;
  await mkdir(dir(), { recursive: true });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // Retention is opt-in (DECISIONS #125): the tests below switch it on unless they test it off.
  vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', '90');
});

afterEach(async () => {
  await whenSessionPruneSettled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(current.root, { recursive: true, force: true });
});

describe('pruneFinishedSessions — what it removes', () => {
  it('removes a finished session past the window and its sidecars, and logs counts, never ids', async () => {
    await put('old', 'imported', { finishedAt: daysAgo(100) });
    for (const id of ['k1', 'k2', 'k3']) await put(id, 'closed', { finishedAt: daysAgo(100) });
    await put('newest', 'pending_review');
    await writeFile(path.join(dir(), 'old.json.1a2b.tmp'), '{', 'utf-8');
    await writeFile(path.join(dir(), 'k1.json.3c4d.tmp'), '{', 'utf-8');

    expect(await pruneFinishedSessions(NOW)).toEqual(['old']);

    expect(await onDisk()).toEqual(['k1', 'k2', 'k3', 'newest']);
    const left = await readdir(dir());
    expect(left).not.toContain('old.json.1a2b.tmp');
    expect(left).toContain('k1.json.3c4d.tmp'); // another session's sidecar stays
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain(
      'retention is on (YNAB_SYNC_SESSION_RETENTION_DAYS=90): removing 1 finished session(s) that finished between 2026-08-19 and 2026-08-19'
    );
    expect(logged).toContain('removed 1 finished session(s)');
    expect(logged).not.toContain('old'); // an id can end in a card's last digits
  });

  it('logs the start, what it passed over and the end, each as its own event', async () => {
    await put('old', 'imported', { finishedAt: daysAgo(100) });
    for (const id of ['k1', 'k2', 'k3']) await put(id, 'closed', { finishedAt: daysAgo(100) });
    await put('newest', 'pending_review');
    await writeFile(file('a copy'), await readFile(file('k1'), 'utf-8'), 'utf-8');

    const records = await recordsLoggedBy(() => pruneFinishedSessions(NOW));

    expect(records.map((r) => [r.event, r.level, r.error?.code, r.attrs])).toEqual([
      ['session.retention_passed_over', 'warn', 'SESSION_NAME_MISMATCH', { count: 1 }],
      ['session.retention_started', 'info', undefined, { count: 1, days: 90 }],
      ['session.retention_completed', 'info', undefined, { count: 1 }],
    ]);
  });

  it('logs a setting it cannot use, and a run that failed', async () => {
    vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', 'soon');
    const ignored = await recordsLoggedBy(() => pruneFinishedSessions(NOW));
    expect(ignored.map((r) => [r.event, r.attrs?.name])).toEqual([
      ['config.value_ignored', 'YNAB_SYNC_SESSION_RETENTION_DAYS'],
    ]);
    vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', '90');
    current.rootThrows = true;
    const failed = await recordsLoggedBy(async () => {
      scheduleSessionPrune('boot');
      await whenSessionPruneSettled();
    });
    expect(failed.map((r) => [r.event, r.error?.code])).toEqual([
      ['session.retention_failed', 'SESSION_RETENTION_FAILED'],
    ]);
  });

  it('says what it is about to remove BEFORE removing it', async () => {
    await put('old', 'imported', { finishedAt: daysAgo(100) });
    for (const id of ['k1', 'k2', 'k3']) await put(id, 'closed', { finishedAt: daysAgo(1) });
    let onDiskWhenAnnounced: string[] = [];
    error.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('retention is on')) {
        onDiskWhenAnnounced = readdirSync(dir());
      }
    });
    await pruneFinishedSessions(NOW);
    expect(onDiskWhenAnnounced).toContain('old.json');
  });

  it('never removes an unfinished session, however old', async () => {
    await put('open', 'pending_review', { createdAt: '2020-01-01T00:00:00.000Z' });
    await put('partial', 'partially_imported', { finishedAt: daysAgo(500) });
    for (const id of ['k1', 'k2', 'k3', 'k4'])
      await put(id, 'imported', { finishedAt: daysAgo(1) });

    expect(await pruneFinishedSessions(NOW)).toEqual([]);
    expect(await onDisk()).toEqual(['k1', 'k2', 'k3', 'k4', 'open', 'partial']);
  });

  it('never removes the newest session of an account, even when it is finished and old', async () => {
    for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      await put(id, 'imported', { finishedAt: daysAgo(300) });
    }
    await put('b-only', 'closed', { ynabAccountId: 'acct-b', finishedAt: daysAgo(300) });

    expect((await pruneFinishedSessions(NOW)).sort()).toEqual(['a1', 'a2']);
    expect(await onDisk()).toEqual(['a3', 'a4', 'a5', 'b-only']);
  });

  it('keeps the newest three finished sessions of each account, whatever their age', async () => {
    for (const id of ['a1', 'a2', 'a3']) await put(id, 'imported', { finishedAt: daysAgo(400) });
    await put('a-open', 'pending_review');
    expect(await pruneFinishedSessions(NOW)).toEqual([]);
  });

  it('never removes a session that finished inside the window', async () => {
    for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      await put(id, 'closed', { finishedAt: daysAgo(89) });
    }
    await put('a-open', 'pending_review');
    expect(await pruneFinishedSessions(NOW)).toEqual([]);
  });

  it('without a recorded finish time, judges by the file’s modification time', async () => {
    await put('stale', 'imported');
    await put('fresh', 'imported');
    for (const id of ['k1', 'k2', 'k3']) await put(id, 'imported', { finishedAt: daysAgo(1) });
    const longAgo = new Date(NOW - 120 * DAY);
    await utimes(file('stale'), longAgo, longAgo);
    const recently = new Date(NOW - 5 * DAY);
    await utimes(file('fresh'), recently, recently);

    expect(await pruneFinishedSessions(NOW)).toEqual(['stale']);
  });

  it('never removes a file from a newer version of the app', async () => {
    for (const id of ['k1', 'k2', 'k3', 'k4'])
      await put(id, 'imported', { finishedAt: daysAgo(1) });
    const future = JSON.stringify({
      ...session({ id: 'future', ynabAccountId: 'acct-a', status: 'imported' }),
      schemaVersion: 2,
      finishedAt: daysAgo(900),
    });
    await writeFile(file('future'), future, 'utf-8');

    await pruneFinishedSessions(NOW);
    expect(await readFile(file('future'), 'utf-8')).toBe(future);
  });
});

describe('pruneFinishedSessions — files that are not what their name says', () => {
  it('a stray file whose id names another account’s only session never removes that session', async () => {
    // Account Z: one finished session, old. A file of account A that claims Z's id.
    await put('z-only', 'imported', { ynabAccountId: 'acct-z', finishedAt: daysAgo(300) });
    // Account A: three finished sessions (all kept), and a stray that is older than all of them.
    for (const id of ['a2', 'a3', 'a4']) await put(id, 'imported', { finishedAt: daysAgo(300) });
    await writeJsonAtomic(
      path.join(dir(), 'stray.json'),
      session({
        id: 'z-only',
        ynabAccountId: 'acct-a',
        createdAt: '2025-01-01T00:00:00.000Z',
        status: 'imported',
        finishedAt: daysAgo(300),
      })
    );

    expect(await pruneFinishedSessions(NOW)).toEqual([]);
    expect(await onDisk()).toEqual(['a2', 'a3', 'a4', 'stray', 'z-only']);
    expect(JSON.stringify(warn.mock.calls)).toContain(
      '1 session file(s) whose name does not match the id inside them'
    );
  });

  it('a copy of a session (a Finder duplicate) never pushes a real one out of the three kept', async () => {
    for (const id of ['a1', 'a2', 'a3', 'a4'])
      await put(id, 'imported', { finishedAt: daysAgo(300) });
    await put('a5', 'pending_review');
    await writeFile(
      path.join(dir(), 'a4 copy.json'),
      await readFile(path.join(dir(), 'a4.json'), 'utf-8'),
      'utf-8'
    );

    expect(await pruneFinishedSessions(NOW)).toEqual(['a1']);
    expect(await onDisk()).toEqual(['a2', 'a3', 'a4', 'a4 copy', 'a5']);
  });
});

describe('pruneFinishedSessions — the retention setting', () => {
  it.each([
    ['unset', undefined],
    ['0', '0'],
  ])('%s removes nothing, however old the finished sessions are', async (_name, value) => {
    for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      await put(id, 'imported', { finishedAt: '2020-01-01T00:00:00.000Z' });
    }
    if (value === undefined) delete process.env.YNAB_SYNC_SESSION_RETENTION_DAYS;
    else vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', value);

    expect(await pruneFinishedSessions(NOW)).toEqual([]);
    expect(await onDisk()).toHaveLength(5);
  });

  async function fiveOld(): Promise<void> {
    for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) {
      await put(id, 'imported', { finishedAt: daysAgo(40) });
    }
  }

  it('a shorter window is honoured', async () => {
    await fiveOld();
    vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', '30');
    expect((await pruneFinishedSessions(NOW)).sort()).toEqual(['a1', 'a2']);
  });

  it.each([['-5'], ['ninety'], ['2.5']])(
    'an invalid value (%j) removes nothing and warns, naming the variable',
    async (raw) => {
      await fiveOld();
      vi.stubEnv('YNAB_SYNC_SESSION_RETENTION_DAYS', raw);
      expect(await pruneFinishedSessions(NOW + 10_000 * DAY)).toEqual([]);
      expect(await onDisk()).toHaveLength(5);
      expect(JSON.stringify(warn.mock.calls)).toContain('YNAB_SYNC_SESSION_RETENTION_DAYS');
    }
  );
});

describe('pruneFinishedSessions — the session lock', () => {
  async function eligible(id = 'target'): Promise<void> {
    await put(id, 'imported', { finishedAt: daysAgo(200) });
    for (const k of ['k1', 'k2', 'k3']) await put(k, 'imported', { finishedAt: daysAgo(1) });
  }

  it('waits for an edit that holds the lock, and the edit never brings the file back', async () => {
    await eligible();
    // The edit reads, waits (an import's YNAB round-trips), then writes. Without the lock the
    // removal lands in the wait and the edit's write puts the file back.
    const edit = mutateSession('target', async (s) => {
      await new Promise((r) => setTimeout(r, 60));
      s.ynabAccountName = 'renamed';
    });
    const prune = pruneFinishedSessions(NOW);
    await Promise.all([edit, prune]);

    expect(await prune).toEqual(['target']);
    expect(await onDisk()).not.toContain('target');
  });

  it('decides again from the directory as it is once it holds the lock', async () => {
    // a1 is old enough and, with a2..a4 newer, outside the three kept. While the removal waits
    // for a1's lock, the three newer finished sessions are deleted by hand: a1 is now the
    // account's only finished session and must stay.
    for (const id of ['a1', 'a2', 'a3', 'a4'])
      await put(id, 'imported', { finishedAt: daysAgo(300) });
    await put('a5', 'pending_review');
    const edit = mutateSession('a1', async (s) => {
      await new Promise((r) => setTimeout(r, 60));
      for (const gone of ['a2', 'a3', 'a4']) await rm(file(gone));
      s.ynabAccountName = 'touched';
    });
    const prune = pruneFinishedSessions(NOW);
    await Promise.all([edit, prune]);

    expect(await prune).toEqual([]);
    expect(await onDisk()).toEqual(['a1', 'a5']);
  });

  it('judges the file as the edit left it, not as the listing saw it', async () => {
    await eligible();
    const edit = mutateSession('target', async (s) => {
      await new Promise((r) => setTimeout(r, 60));
      s.status = 'pending_review'; // reopened while the removal waited for the lock
    });
    const prune = pruneFinishedSessions(NOW);
    await Promise.all([edit, prune]);

    expect(await prune).toEqual([]);
    expect(await onDisk()).toContain('target');
  });

  it('an edit after the removal finds no session (a 404 upstream) and writes nothing', async () => {
    await eligible();
    await pruneFinishedSessions(NOW);
    await expect(
      mutateSession('target', (s) => {
        s.ynabAccountName = 'too late';
      })
    ).rejects.toThrow(/ENOENT/);
    expect(await onDisk()).not.toContain('target');
  });
});

describe('scheduleSessionPrune', () => {
  it('runs in the background and never throws, even when the prune itself fails', async () => {
    current.rootThrows = true;
    expect(() => scheduleSessionPrune('boot')).not.toThrow();
    await whenSessionPruneSettled();
    expect(JSON.stringify(error.mock.calls)).toContain('removing old finished sessions failed');
  });

  it('folds calls that arrive while one runs into exactly one more run', async () => {
    for (const id of ['a1', 'a2', 'a3', 'a4']) {
      await put(id, 'imported', { finishedAt: '2020-01-01T00:00:00.000Z' });
    }
    const before = __sessionPruneRunsForTests();
    scheduleSessionPrune('import'); // starts a run
    scheduleSessionPrune('import'); // these three arrive while it runs
    scheduleSessionPrune('close');
    scheduleSessionPrune('import');
    await whenSessionPruneSettled();
    expect(__sessionPruneRunsForTests() - before).toBe(2);
    expect(await onDisk()).toEqual(['a2', 'a3', 'a4']);

    scheduleSessionPrune('close'); // after it settled: a run of its own
    await whenSessionPruneSettled();
    expect(__sessionPruneRunsForTests() - before).toBe(3);
  });
});

describe('a session file from a newer version', () => {
  it('is refused with a fixed 409 by load and by mutate, and the file is left as it is', async () => {
    const text = JSON.stringify({ ...session({ id: 'future' }), schemaVersion: 7 });
    await writeFile(file('future'), text, 'utf-8');
    const before = (await stat(file('future'))).mtimeMs;

    for (const attempt of [
      () => loadSession('future'),
      () =>
        mutateSession('future', (s) => {
          s.status = 'closed';
        }),
    ]) {
      const err: unknown = await attempt().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(409);
      expect((err as ApiError).message).toBe(SCHEMA_REFUSALS.newer);
    }
    expect(await readFile(file('future'), 'utf-8')).toBe(text);
    expect((await stat(file('future'))).mtimeMs).toBe(before);
  });
});
