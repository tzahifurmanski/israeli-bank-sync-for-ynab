// @vitest-environment node
/**
 * The row PATCH against the REAL session store on a real temp directory (only the project root
 * is mocked), so "the file is byte-identical" is asserted on the file itself, and so the lock
 * and the read it protects are the real ones. The neighbouring `route.test.ts` fakes the store.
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
  RTA_NAME,
  itemAt,
} from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { selectableCategories } from '@sync/category-policy';
import type { SyncSession, SyncSessionStatus } from '@sync/types';
import { routeRequest } from '@/lib/test-support/route-request';
import { UNCONFIRMED_EDIT_MESSAGE } from '@/lib/row-patch';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { mutateSession } from '@/lib/session-store';
import { PATCH } from './route';

const file = () => path.join(current.root, 'data', 'sessions', 's1.json');
const bytes = () => readFile(file(), 'utf-8');
const seed = (s: SyncSession) => writeJsonAtomic(file(), s);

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

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'row-patch-'));
  await mkdir(path.dirname(file()), { recursive: true });
});
afterEach(async () => {
  await rm(current.root, { recursive: true, force: true });
});

it('checks the Undo snapshot under the session lock, including edits that kept the status', async () => {
  const approved = candidateRow({ rowId: 'new-1', reviewStatus: 'approved' });
  await seed(makeSession({ newTransactions: [approved] }));
  const before = await bytes();
  const malformed = await callPatch({ reviewStatus: 'pending', undoIfUnchanged: null });
  expect(malformed.status).toBe(400);
  expect(await bytes()).toBe(before);
  const stale = await callPatch({
    reviewStatus: 'pending',
    undoIfUnchanged: { ...approved, memo: 'earlier' },
  });
  expect(stale.status).toBe(409);
  expect(await bytes()).toBe(before);
  const restored = await callPatch({ reviewStatus: 'pending', undoIfUnchanged: approved });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ ...approved, reviewStatus: 'pending' });
});

describe('row PATCH — a finished session is immutable', () => {
  it.each(['imported', 'closed'] as const)('a %s session: 409, file untouched', async (status) => {
    await seed(
      makeSession({
        status: status as SyncSessionStatus,
        newTransactions: [candidateRow({ rowId: 'new-1' })],
      })
    );
    const before = await bytes();

    const res = await callPatch({ memo: 'edited' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This review is finished' });
    expect(await bytes()).toBe(before);
  });
});

describe('row PATCH — reviewStatus imported is never client-settable', () => {
  it('400s and leaves the file untouched', async () => {
    await seed(makeSession({ newTransactions: [candidateRow({ rowId: 'new-1' })] }));
    const before = await bytes();

    const res = await callPatch({ reviewStatus: 'imported' });

    expect(res.status).toBe(400);
    expect(await bytes()).toBe(before);
  });
});

describe('row PATCH — an imported row is immutable in a still-open session', () => {
  it.each([
    ['a new row', 'new-1'],
    ['a pending-update row', 'upd-1'],
  ])('%s: 409, file untouched', async (_label, rowId) => {
    await seed(
      makeSession({
        status: 'partially_imported',
        newTransactions: [candidateRow({ rowId: 'new-1', reviewStatus: 'imported' })],
        pendingUpdates: [pendingRow({ rowId: 'upd-1', reviewStatus: 'imported' })],
      })
    );
    const before = await bytes();

    const res = await callPatch({ memo: 'edited', reviewStatus: 'skipped' }, rowId);

    expect(res.status).toBe(409);
    expect(await bytes()).toBe(before);
  });

  it('still edits the other (not imported) row of the same session', async () => {
    await seed(
      makeSession({
        status: 'partially_imported',
        newTransactions: [
          candidateRow({ rowId: 'new-1', reviewStatus: 'imported' }),
          candidateRow({ rowId: 'new-2' }),
        ],
      })
    );

    const res = await callPatch({ memo: 'ok' }, 'new-2');

    expect(res.status).toBe(200);
    expect(((await res.json()) as { memo: string }).memo).toBe('ok');
  });
});

describe('row PATCH — a row whose import got no answer can change only its review status', () => {
  // YNAB may already hold the row as the lost attempt sent it; an edit now would show in review
  // and be captured as an alias, while YNAB keeps the old values.
  const unconfirmed = () =>
    makeSession({
      status: 'partially_imported',
      categories: policyCategories(),
      newTransactions: [
        candidateRow({
          rowId: 'new-1',
          reviewStatus: 'approved',
          categoryId: itemAt(itemAt(selectableCategories(policyCategories()), 0).categories, 0).id,
          createOutcomeUnknown: true,
        }),
      ],
    });

  it.each([
    ['the payee', { payeeName: 'Corner Books' }],
    ['the category', { categoryId: null, categoryName: null }],
    ['the memo', { memo: 'gift' }],
    ['the split', { splitLines: [splitLine({ amount: -100000 })] }],
    ['the transfer target', { transferPayeeId: 'tp-1', transferAccountId: 'acct-2' }],
    ['the status together with a field', { reviewStatus: 'pending', memo: 'gift' }],
  ])('%s: 409 saying why, file untouched', async (_label, patch) => {
    await seed(unconfirmed());
    const before = await bytes();

    const res = await callPatch(patch);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(UNCONFIRMED_EDIT_MESSAGE);
    expect(await bytes()).toBe(before);
  });

  it('a review-status change alone still works, and keeps the mark', async () => {
    await seed(unconfirmed());

    const res = await callPatch({ reviewStatus: 'skipped' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reviewStatus: 'skipped', createOutcomeUnknown: true });
  });
});

describe('row PATCH — a new category must be one the picker offered', () => {
  const extra = {
    groupId: 'g2',
    groupName: 'Fun',
    categories: [{ id: 'fun', name: 'Fun', fullName: 'Fun / Fun' }],
  };
  const snapshot = () => policyCategories({ extraGroups: [extra] });
  const seedRow = (over = {}) =>
    seed(
      makeSession({
        categories: snapshot(),
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            provider: { date: '2026-02-01', amount: 100, description: 'In', type: 'normal' },
            ...over,
          }),
        ],
      })
    );

  it('accepts every category the picker offers for this snapshot (on an inflow row)', async () => {
    const offered = selectableCategories(snapshot()).flatMap((g) => g.categories);
    expect(offered.length).toBeGreaterThanOrEqual(3); // RTA, groceries, fun — the test is not vacuous
    for (const cat of offered) {
      await seedRow();
      const res = await callPatch({ categoryId: cat.id, categoryName: cat.fullName });
      expect(res.status, cat.fullName).toBe(200);
    }
  });

  it('accepts income-only Ready to Assign on an inflow, as before', async () => {
    await seedRow();
    const res = await callPatch({ categoryId: RTA_ID, categoryName: RTA_NAME });
    expect(res.status).toBe(200);
  });

  it('400s an id that is not in the snapshot, without echoing it; file untouched', async () => {
    await seedRow();
    const before = await bytes();

    const res = await callPatch({ categoryId: 'not-in-snapshot-123', categoryName: 'Groceries' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain('not-in-snapshot-123');
    expect(await bytes()).toBe(before);
  });

  it('400s an unassignable internal category (Uncategorized) the picker never lists', async () => {
    await seedRow();
    const res = await callPatch({ categoryId: 'uncat', categoryName: 'Uncategorized' });
    expect(res.status).toBe(400);
  });

  it('never rejects a patch that keeps the row on a category the snapshot no longer lists', async () => {
    await seedRow({ categoryId: 'hidden-since', categoryName: 'Old' });
    const same = await callPatch({ categoryId: 'hidden-since', categoryName: 'Old', memo: 'm' });
    expect(same.status).toBe(200);
    const memoOnly = await callPatch({ memo: 'again' });
    expect(memoOnly.status).toBe(200);
  });

  it('400s a split line carrying an unknown category id, but accepts the picker ids', async () => {
    await seed(
      makeSession({
        categories: snapshot(),
        newTransactions: [candidateRow({ rowId: 'new-1' })], // -100 => -100000 milliunits
      })
    );
    const lines = (idB: string) => [
      splitLine({ lineId: 'a', amount: -60000, categoryId: 'groceries', categoryName: 'G' }),
      splitLine({ lineId: 'b', amount: -40000, categoryId: idB, categoryName: 'B' }),
    ];

    const bad = await callPatch({ splitLines: lines('nope') });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).not.toContain('nope');

    const good = await callPatch({ splitLines: lines('fun') });
    expect(good.status).toBe(200);
  });

  it('an empty category snapshot (older session, failed fetch) checks nothing', async () => {
    await seed(
      makeSession({ categories: [], newTransactions: [candidateRow({ rowId: 'new-1' })] })
    );
    const res = await callPatch({ categoryId: 'anything-goes', categoryName: 'Whatever' });
    expect(res.status).toBe(200);
  });

  it('keeps a categoryLocked pending row working', async () => {
    await seed(
      makeSession({
        categories: snapshot(),
        pendingUpdates: [pendingRow({ rowId: 'upd-1', categoryId: null, categoryLocked: true })],
      })
    );
    const res = await callPatch({ memo: 'note', reviewStatus: 'approved' }, 'upd-1');
    expect(res.status).toBe(200);
  });
});

describe('row PATCH — validation runs against the session as LOCKED, not an earlier copy', () => {
  it('rejects an income-only category when a concurrent edit made the row an outflow', async () => {
    // The row is an inflow when the request arrives, so an unlocked pre-read would pass the
    // income-only check. A writer holding the lock flips it to an outflow first; the PATCH,
    // queued behind it, must be judged against THAT.
    await seed(
      makeSession({
        categories: policyCategories(),
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            provider: { date: '2026-02-01', amount: 100, description: 'In', type: 'normal' },
          }),
        ],
      })
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));

    const writer = mutateSession('s1', async (s) => {
      holding();
      await gate;
      itemAt(s.newTransactions, 0).provider.amount = -100;
    });
    await held;
    const patch = callPatch({ categoryId: RTA_ID, categoryName: RTA_NAME });
    // let the PATCH run as far as it can while the writer still holds the lock
    await new Promise((r) => setTimeout(r, 50));
    release();
    await writer;
    const res = await patch;

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('income-only');
    const saved = JSON.parse(await bytes()) as SyncSession;
    expect(saved.newTransactions[0]?.categoryId).toBeNull();
  });

  it('409s a PATCH that was queued behind the close of its session', async () => {
    await seed(makeSession({ newTransactions: [candidateRow({ rowId: 'new-1' })] }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const closer = mutateSession('s1', async (s) => {
      holding();
      await gate;
      s.status = 'closed';
    });
    await held;
    const patch = callPatch({ memo: 'late', categoryId: 'c', categoryName: 'C' });
    await new Promise((r) => setTimeout(r, 50));
    release();
    await closer;

    const res = await patch;

    expect(res.status).toBe(409);
    expect((JSON.parse(await bytes()) as SyncSession).newTransactions[0]?.memo).toBeNull();
  });
});

describe('row PATCH — size caps through the route', () => {
  it('400s a memo of 501 chars and a payee of 201, accepts the limits', async () => {
    await seed(makeSession({ newTransactions: [candidateRow({ rowId: 'new-1' })] }));
    expect((await callPatch({ memo: 'm'.repeat(500), payeeName: 'p'.repeat(200) })).status).toBe(
      200
    );
    const before = await bytes();
    expect((await callPatch({ memo: 'm'.repeat(501) })).status).toBe(400);
    expect((await callPatch({ payeeName: 'p'.repeat(201) })).status).toBe(400);
    expect(await bytes()).toBe(before);
  });
});
