// @vitest-environment node
/**
 * A batch create with no clear answer, then a retry, leaves exactly one copy of every row.
 *
 * The YNAB client gives each request 30 s. When the batch create times out, the import route
 * cannot tell whether YNAB saved the rows. A retry re-sends them: a row WITH an import id comes
 * back as a duplicate (YNAB knows the id), but a row WITHOUT one (a charge still pending at the
 * card company has no bank identifier) would be created a second time. So a row from such a
 * batch that has no import id is held back on the retry, and the next sync, whose matcher sees
 * what YNAB really has, is where it is offered again or found.
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { advanceMinutes } from './harness/clock';
import { patchRow, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

const SESSION_1 = '2026-06-01T09-00-00_max_7101A';
const SESSION_2 = '2026-06-01T09-10-00_max_7101A';

/** One row the bank identifies (so it gets an import id) and one it does not. */
function cannedRows() {
  return [
    bankRow({ date: '2026-05-08', amount: -42, description: 'CAFE NOIR', identifier: '9001' }),
    bankRow({ date: '2026-05-09', amount: -61, description: 'PIZZA PLACE' }),
  ];
}

async function approveBoth(): Promise<void> {
  for (const rowId of ['new-1', 'new-2']) {
    const res = await patchRow(SESSION_1, rowId, {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      reviewStatus: 'approved',
    });
    expect(res.status).toBe(200);
  }
}

/** The rows YNAB holds for one bank row, matched by date and amount. */
function copiesIn(s: Scenario, date: string, amount: number) {
  return s.ynab.created().filter((t) => t.date === date && t.amount === amount);
}

describe('scenario: a batch create times out, then the import is retried', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
    s.scraper.set('max', cannedRows());
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('YNAB saved the batch: the retry creates nothing twice, and the next sync finds both rows', async () => {
    // Arrange — sync, approve both rows, and lose YNAB's answer to the first create.
    await s.sync();
    const session = await s.readSession(SESSION_1);
    expect(session.newTransactions.map((t) => t.provider.identifier ?? null)).toEqual([
      '9001',
      null,
    ]);
    await approveBoth();
    s.ynab.failNextCreate('after-commit');

    // Act 1 — the first import: YNAB saves both rows, the route sees a timeout.
    const first = await importSession<ImportRouteResponse>(SESSION_1);

    // Assert 1 — reported as a batch failure; both rows stay approved, marked unconfirmed.
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(0);
    expect(first.body.errors).toHaveLength(1);
    expect(first.body.errors[0]?.rowId).toBe('batch-create');
    expect(first.body.errors[0]?.error).toContain('timed out');
    expect(s.ynab.created()).toHaveLength(2);
    const afterFirst = await s.readSession(SESSION_1);
    expect(afterFirst.status).toBe('partially_imported');
    expect(
      afterFirst.newTransactions.map((t) => [t.rowId, t.reviewStatus, t.createOutcomeUnknown])
    ).toEqual([
      ['new-1', 'approved', true],
      ['new-2', 'approved', true],
    ]);

    // Act 2 — the retry.
    const retry = await importSession<ImportRouteResponse>(SESSION_1);

    // Assert 2 — only the row with an import id is re-sent; YNAB answers "duplicate", which for
    // an unconfirmed row proves the first attempt saved it. The id-less row is held back.
    const creates = s.ynab.calls.filter((c) => c.method === 'createTransactions');
    expect(creates).toHaveLength(2);
    expect(creates[1]?.args[1]).toEqual([
      expect.objectContaining({ payee_name: 'CAFE NOIR', import_id: 'ys:max:260508.9001.-42000' }),
    ]);
    expect(retry.body.created).toBe(1);
    expect(retry.body.duplicateRowIds).toEqual([]);
    expect(retry.body.duplicateImportIds).toEqual([]);
    expect(retry.body.errors.map((e) => e.rowId)).toEqual(['new-2']);
    expect(retry.body.errors[0]?.error).toContain('held back');
    const afterRetry = await s.readSession(SESSION_1);
    const [cafe, pizza] = afterRetry.newTransactions;
    expect(cafe).toMatchObject({ reviewStatus: 'imported' });
    expect(cafe).not.toHaveProperty('createOutcomeUnknown');
    expect(cafe).not.toHaveProperty('duplicateImportId');
    expect(pizza).toMatchObject({ reviewStatus: 'approved', createOutcomeUnknown: true });

    // The acceptance: exactly one copy of every row in YNAB.
    expect(s.ynab.created()).toHaveLength(2);
    expect(copiesIn(s, '2026-05-08', -42000)).toHaveLength(1);
    expect(copiesIn(s, '2026-05-09', -61000)).toHaveLength(1);

    // Act 3 — sync again, as the held row's message says.
    advanceMinutes(10);
    await s.sync();

    // Assert 3 — the matcher finds both rows in YNAB: nothing is offered, nothing is lost.
    const next = await s.readSession(SESSION_2);
    expect(next.stats).toMatchObject({ totalFetched: 2, matched: 2, new: 0, pendingMatches: 0 });
    expect(s.ynab.created()).toHaveLength(2);
  });

  it('YNAB saved nothing: the retry creates the row with an import id, and the next sync offers the other', async () => {
    await s.sync();
    await approveBoth();
    s.ynab.failNextCreate('before-commit');

    const first = await importSession<ImportRouteResponse>(SESSION_1);
    expect(first.body.errors.map((e) => e.rowId)).toEqual(['batch-create']);
    expect(s.ynab.created()).toHaveLength(0);

    // The retry: the row with an import id is created; the id-less one is held back, because
    // the route cannot tell this case from the one above.
    const retry = await importSession<ImportRouteResponse>(SESSION_1);
    expect(retry.body.created).toBe(1);
    expect(retry.body.errors.map((e) => e.rowId)).toEqual(['new-2']);
    expect(s.ynab.created().map((t) => t.payee_name)).toEqual(['CAFE NOIR']);

    // The next sync offers the held row again, because YNAB does not have it…
    advanceMinutes(10);
    await s.sync();
    const next = await s.readSession(SESSION_2);
    expect(next.stats).toMatchObject({ matched: 1, new: 1 });
    expect(next.newTransactions.map((t) => t.provider.description)).toEqual(['PIZZA PLACE']);
    expect(next.newTransactions[0]).not.toHaveProperty('createOutcomeUnknown');

    // …and importing it there creates it once.
    await patchRow(SESSION_2, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      reviewStatus: 'approved',
    });
    const imported = await importSession<ImportRouteResponse>(SESSION_2);
    expect(imported.body).toMatchObject({ created: 1, errors: [] });
    expect(copiesIn(s, '2026-05-08', -42000)).toHaveLength(1);
    expect(copiesIn(s, '2026-05-09', -61000)).toHaveLength(1);
  });

  it('YNAB refused the batch (a 4xx answer): nothing is marked unconfirmed, and the retry sends both', async () => {
    await s.sync();
    await approveBoth();
    s.ynab.failNextCreate('before-commit', new Error('YNAB API error (400): invalid budget'));

    const first = await importSession<ImportRouteResponse>(SESSION_1);
    expect(first.body.errors.map((e) => e.rowId)).toEqual(['batch-create']);
    const afterFirst = await s.readSession(SESSION_1);
    expect(afterFirst.newTransactions.every((t) => t.createOutcomeUnknown === undefined)).toBe(
      true
    );

    const retry = await importSession<ImportRouteResponse>(SESSION_1);
    expect(retry.body).toMatchObject({ created: 2, errors: [] });
    expect(s.ynab.created()).toHaveLength(2);
  });

  it('an unconfirmed row cannot be edited before the retry, so YNAB and the session never disagree', async () => {
    await s.sync();
    await approveBoth();
    s.ynab.failNextCreate('after-commit');
    await importSession<ImportRouteResponse>(SESSION_1);

    // Every edit but its review status is refused: YNAB may already hold the row as first sent.
    for (const edit of [
      { payeeName: 'Corner Books' },
      { categoryId: 'cat-groceries', categoryName: '🍎 Groceries' },
      { memo: 'gift' },
      { transferPayeeId: 'tp-poalim', transferAccountId: 'aa000003-0000-4000-8000-000000000003' },
    ]) {
      const res = await patchRow<{ error: string }>(SESSION_1, 'new-1', edit);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('may already be in YNAB');
    }
    expect((await patchRow(SESSION_1, 'new-1', { reviewStatus: 'pending' })).status).toBe(200);
    expect((await patchRow(SESSION_1, 'new-1', { reviewStatus: 'approved' })).status).toBe(200);

    const retry = await importSession<ImportRouteResponse>(SESSION_1);

    expect(retry.body.created).toBe(1);
    const row = (await s.readSession(SESSION_1)).newTransactions[0];
    expect(row).toMatchObject({
      reviewStatus: 'imported',
      payeeName: 'CAFE NOIR',
      categoryId: 'cat-dining',
      memo: null,
    });
    const [inYnab] = copiesIn(s, '2026-05-08', -42000);
    expect(inYnab).toMatchObject({
      payee_name: 'CAFE NOIR',
      category_id: 'cat-dining',
      memo: null,
    });
    expect(await s.exists('config/payee-aliases.json')).toBe(false);
  });
});
