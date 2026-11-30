// @vitest-environment node
/**
 * Real-disk proof that `mutateSession` holds its lock across the whole read → mutate → write
 * critical section (Task 1 review follow-up).
 *
 * `session-store.test.ts` mocks `@sync/session-writer` with a shared in-memory object — every
 * `loadSyncSession` call returns the SAME reference, so it cannot distinguish a locked
 * read-modify-write from an unlocked one (both end up mutating the one shared object either
 * way). This file mocks ONLY `@/lib/project-root` (→ a fresh `mkdtemp`'d root per test) and lets
 * `readSession`/`writeSyncSession` hit the REAL filesystem, so a race would show up exactly as
 * it does in production: a stale in-memory snapshot silently overwriting a concurrent write.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { session, candidateRow, splitLine } from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import type { SyncSession } from '@sync/types';
import { ApiError } from './api-errors';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { mutateSession, updateTransaction, loadSession } from './session-store';

const sessionFile = () => path.join(current.root, 'data', 'sessions', 's1.json');
const onDisk = async () => JSON.parse(await readFile(sessionFile(), 'utf-8')) as SyncSession;

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'session-store-lock-'));
  await mkdir(path.dirname(sessionFile()), { recursive: true });
  await writeJsonAtomic(
    sessionFile(),
    session({ id: 's1', newTransactions: [candidateRow({ rowId: 'new-1', memo: null })] })
  );
});

afterEach(async () => {
  await rm(current.root, { recursive: true, force: true });
});

describe('mutateSession — real-disk lock proof', () => {
  it('serializes a slow mutation against a concurrent updateTransaction — both changes land', async () => {
    // Start the slow mutation but don't await it yet — it's the one that "spends seconds in
    // YNAB round-trips" in the real import route.
    const slow = mutateSession('s1', async (s) => {
      await new Promise((r) => setTimeout(r, 25));
      // Not a status flip: a finished session now refuses a row edit (409), which is covered in
      // the route's `route.immutable.test.ts`. This test is about the lock, so any field will do.
      s.ynabAccountName = 'Renamed under the lock';
    });
    // If the lock doesn't hold, this PATCH-equivalent read races the slow mutation's stale
    // in-memory snapshot and its write either gets lost (memo missing) or clobbers the slow
    // mutation's change (account name missing) depending on write order.
    await updateTransaction('s1', 'new-1', { memo: 'kept' });
    await slow;

    const saved = await onDisk();
    expect(saved.ynabAccountName).toBe('Renamed under the lock');
    expect(saved.newTransactions[0]?.memo).toBe('kept');
  });

  it('skipWrite() leaves the file untouched', async () => {
    await mutateSession('s1', async (s, ctx) => {
      s.status = 'closed';
      ctx.skipWrite();
    });

    // mtime-based assertions are a known CI flake here (resolution gotchas) — the on-disk
    // content is what actually proves skipWrite worked: had the write NOT been skipped, this
    // would read back 'closed' instead of the builder's default.
    expect((await onDisk()).status).toBe('pending_review');
  });

  it('a throwing callback writes nothing', async () => {
    await expect(
      mutateSession('s1', async (s) => {
        s.status = 'closed';
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect((await onDisk()).status).toBe('pending_review');
  });
});

describe('approval demotion on patch', () => {
  it('demotes an approved row to pending on disk when a patch removes its only categorization', async () => {
    await writeJsonAtomic(
      sessionFile(),
      session({
        id: 's1',
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus: 'approved',
            categoryId: null,
            categoryName: null,
            splitLines: [
              splitLine({ lineId: 'l1', amount: -60000, categoryId: 'cat-1' }),
              splitLine({ lineId: 'l2', amount: -40000, categoryId: 'cat-2' }),
            ],
          }),
        ],
      })
    );

    await updateTransaction('s1', 'new-1', { splitLines: null });

    const saved = await onDisk();
    expect(saved.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(saved.newTransactions[0]?.splitLines).toBeNull();
  });

  it('leaves a pending row approved when a patch approves it and it genuinely has a category', async () => {
    await writeJsonAtomic(
      sessionFile(),
      session({
        id: 's1',
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus: 'pending',
            categoryId: 'cat-1',
            categoryName: 'Groceries',
          }),
        ],
      })
    );

    await updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });

    const saved = await onDisk();
    expect(saved.newTransactions[0]?.reviewStatus).toBe('approved');
  });
});

describe('typed store errors', () => {
  it('rejects a traversal id with a 400 ApiError that does not echo it', async () => {
    const err = await loadSession('../etc').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).not.toContain('etc');
  });

  it('reports an unknown rowId as a 404 ApiError', async () => {
    const err = await updateTransaction('s1', 'nope', { memo: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
  });
});
