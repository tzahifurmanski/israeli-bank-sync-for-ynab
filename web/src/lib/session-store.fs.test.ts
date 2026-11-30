// @vitest-environment node
/**
 * Real-filesystem tests for `listSessions`/`loadSession`/`mutateSession` —
 * session-store.ts's disk round trip (the atomic writer, the real `listSyncSessions`/
 * `loadSyncSession`, the `sanitizeSessionCategories` heal-on-read) never ran for real before
 * this: `session-store.test.ts`'s describe blocks all drive `updateTransaction` against an
 * in-memory fake `@sync/session-writer`. This file mocks ONLY `@/lib/project-root` — the same
 * shape as the other five B1 files (`project-root`, `write-lock`, `payee-aliases-store`,
 * `sync-decisions-store`, `accounts-config`) — `@sync/session-writer` is the real module, and
 * a real `mkdtempSync` root stands in for the project root. Never mocks `node:fs`.
 *
 * Sessions are SEEDED with `writeSyncSession` (what the sync worker does for a brand-new
 * session); the web app itself only ever mutates an existing session through `mutateSession`
 * (`saveSession` no longer exists), which is what the round-trip tests exercise.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  session as makeSession,
  shopCandidateRow as newRow,
  pendingRow,
  RTA_NAME,
  itemAt,
} from '@sync/test-support';
import { writeSyncSession } from '@sync/session-writer';
import type { SyncSession } from '@sync/types';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { listSessions, loadSession, mutateSession } from './session-store';

let root: string;

function sessionsDir(): string {
  return path.join(root, 'data', 'sessions');
}

/** Seed a session file the way the sync worker creates one — outside the web app's lock. */
async function seed(s: SyncSession): Promise<void> {
  await writeSyncSession(s, sessionsDir());
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-session-store-'));
  current.root = root;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listSessions / loadSession / mutateSession — real filesystem round trip', () => {
  it('round-trips a full session through mutateSession then loadSession (deep-equal)', async () => {
    const s = makeSession({ id: 'sess-a', newTransactions: [newRow()] });
    await seed(s);

    await mutateSession('sess-a', (live) => {
      itemAt(live.newTransactions, 0).memo = 'edited';
    });
    const loaded = await loadSession('sess-a');

    expect(loaded).toEqual({
      ...s,
      newTransactions: [{ ...s.newTransactions[0], memo: 'edited' }],
    });
  });

  it('mutateSession writes via the atomic writer, leaving no .tmp file behind', async () => {
    await seed(makeSession({ id: 'sess-atomic' }));

    await mutateSession('sess-atomic', (live) => {
      live.status = 'closed';
    });

    expect(readdirSync(sessionsDir())).toEqual(['sess-atomic.json']);
  });

  it('listSessions returns summaries sorted by createdAt descending', async () => {
    await seed(makeSession({ id: 'old', createdAt: '2026-01-01T00:00:00.000Z' }));
    await seed(makeSession({ id: 'new', createdAt: '2026-03-01T00:00:00.000Z' }));
    await seed(makeSession({ id: 'mid', createdAt: '2026-02-01T00:00:00.000Z' }));

    const summaries = await listSessions();

    expect(summaries.map((s) => s.id)).toEqual(['new', 'mid', 'old']);
  });

  it('listSessions skips a non-JSON file dropped into the sessions directory', async () => {
    await seed(makeSession({ id: 'sess-a' }));
    writeFileSync(path.join(sessionsDir(), 'README.txt'), 'not a session');

    const summaries = await listSessions();

    expect(summaries.map((s) => s.id)).toEqual(['sess-a']);
  });

  it('loadSession on a missing id rejects with an error whose message contains ENOENT', async () => {
    await expect(loadSession('does-not-exist')).rejects.toThrow(/ENOENT/);
  });

  it('upgrades a pre-bankMemo pending row through loadSession so its empty memo cannot wipe the YNAB memo', async () => {
    const row = pendingRow({
      memo: null,
      provider: { ...pendingRow().provider, memo: 'raw bank memo' },
      ynabTransaction: { ...pendingRow().ynabTransaction, memo: 'my note' },
    });
    delete row.bankMemo;
    await seed(makeSession({ id: 'sess-memo', pendingUpdates: [row] }));

    const [loaded] = (await loadSession('sess-memo')).pendingUpdates;

    expect(loaded).toMatchObject({ memo: 'my note', bankMemo: 'raw bank memo' });
  });

  it('heals an income-only category on an expense row through loadSession, leaving the raw file untouched', async () => {
    const raw = makeSession({
      id: 'sess-heal',
      categories: [], // categoryId unresolved in the snapshot -> falls back to categoryName
      newTransactions: [
        newRow({
          categoryId: 'cat-rta',
          categoryName: RTA_NAME,
          reviewStatus: 'approved',
        }),
      ],
    });
    await seed(raw);

    const loaded = await loadSession('sess-heal');

    expect(loaded.newTransactions[0]).toMatchObject({
      categoryId: null,
      categoryName: null,
      reviewStatus: 'pending',
    });

    const rawOnDisk = JSON.parse(
      readFileSync(path.join(sessionsDir(), 'sess-heal.json'), 'utf-8')
    ) as SyncSession;
    expect(rawOnDisk.newTransactions[0]).toMatchObject({
      categoryId: 'cat-rta',
      categoryName: RTA_NAME,
      reviewStatus: 'approved',
    });
  });
});
