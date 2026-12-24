// @vitest-environment node
/**
 * Scenario: picking a category in review, accepting the "Always categorise <payee> as
 * <category>" offer (`POST /api/category-rules`), and syncing again suggests that category
 * for the same payee and sign, with `source: 'rule'` (AC-1, AC-3).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { advanceMinutes } from './harness/clock';
import { SEED_SUPERPHARM_HISTORY } from './harness/fixtures';
import { patchRow } from './harness/routes';
import { SEED_CATEGORY_RULES } from './harness/seeds';
import { routeRequest } from '@/lib/test-support/route-request';
import { POST as postCategoryRule } from '@/app/api/category-rules/route';
import type { CategoryRules } from '@sync/category-rules';

describe('scenario: review category pick → category rule saved → suggested on next sync', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('suggests the learned category with source "rule" on the next sync for the same payee and sign', async () => {
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-11',
        amount: -64.5,
        description: 'NORTH SHORE BAKERS',
        identifier: '4001',
      }),
    ]);

    // 1. First sync: no history, no matching rule -> uncategorized.
    const first = await s.sync();
    const sessionId1 = '2026-06-01T09-00-00_max_7101A';
    expect(first.sessionIds).toEqual([sessionId1]);
    const session1 = await s.readSession(sessionId1);
    expect(session1.newTransactions[0]).toMatchObject({
      rowId: 'new-1',
      payeeName: 'NORTH SHORE BAKERS',
      categoryId: null,
      categorySuggestion: null,
    });

    // 2. User picks a category in review and accepts the offer -> POST /api/category-rules.
    await patchRow(sessionId1, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });
    const ruleRes = await postCategoryRule(
      routeRequest('/api/category-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payee: 'NORTH SHORE BAKERS',
          sign: 'outflow',
          categoryName: 'Going out/Dining Out',
        }),
      })
    );
    expect(ruleRes.status).toBe(200);

    // Existing rules and their order are preserved, and the app-written rule is marked.
    const rulesFile = await s.readJson<CategoryRules>('config/category-rules.json');
    expect(rulesFile.rules).toEqual([
      {
        payee: 'NORTH SHORE BAKERS',
        sign: 'outflow',
        categoryName: 'Going out/Dining Out',
        source: 'review',
      },
      ...SEED_CATEGORY_RULES.rules,
    ]);

    // 3. Next sync: a fresh outflow AND a fresh inflow for the same payee.
    advanceMinutes(10);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-11',
        amount: -64.5,
        description: 'NORTH SHORE BAKERS',
        identifier: '4001',
      }),
      bankRow({
        date: '2026-05-20',
        amount: -42.0,
        description: 'north shore bakers',
        identifier: '4002',
      }),
      bankRow({
        date: '2026-05-21',
        amount: 20.0,
        description: 'NORTH SHORE BAKERS',
        identifier: '4003',
      }),
    ]);

    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';
    expect(second.sessionIds).toEqual([sessionId2]);
    const session2 = await s.readSession(sessionId2);

    const outflowRow = session2.newTransactions.find((r) => r.provider.identifier === '4002');
    expect(outflowRow).toMatchObject({
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      categorySuggestion: {
        categoryId: 'cat-dining',
        categoryName: 'Going out/Dining Out',
        source: 'rule',
        confidence: 'medium',
      },
    });

    const inflowRow = session2.newTransactions.find((r) => r.provider.identifier === '4003');
    expect(inflowRow).toMatchObject({
      categoryId: null,
      categorySuggestion: null,
    });
  });

  it('prepends over a hand-written regex rule when changing a rule-suggested category', async () => {
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    // 'מאפה' matches SEED_CATEGORY_RULES (Groceries).
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-11',
        amount: -32.0,
        description: 'מאפה הצפון',
        identifier: '4010',
      }),
    ]);

    const first = await s.sync();
    const sessionId1 = first.sessionIds[0]!;
    const session1 = await s.readSession(sessionId1);
    expect(session1.newTransactions[0]).toMatchObject({
      categoryId: 'cat-groceries',
      categorySuggestion: { source: 'rule' },
    });

    await patchRow(sessionId1, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });
    const ruleRes = await postCategoryRule(
      routeRequest('/api/category-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payee: 'מאפה הצפון',
          sign: 'outflow',
          categoryName: 'Going out/Dining Out',
        }),
      })
    );
    expect(ruleRes.status).toBe(200);

    advanceMinutes(10);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-20',
        amount: -28.0,
        description: 'מאפה הצפון',
        identifier: '4011',
      }),
    ]);

    const second = await s.sync();
    const session2 = await s.readSession(second.sessionIds[0]!);
    expect(session2.newTransactions[0]).toMatchObject({
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      categorySuggestion: {
        categoryId: 'cat-dining',
        categoryName: 'Going out/Dining Out',
        source: 'rule',
        confidence: 'medium',
      },
    });
  });

  it('keeps YNAB payee history ahead of category rules (explaining why history rows suppress the offer)', async () => {
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    const ruleRes = await postCategoryRule(
      routeRequest('/api/category-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payee: 'Super-Pharm',
          sign: 'outflow',
          categoryName: 'Going out/Dining Out',
        }),
      })
    );
    expect(ruleRes.status).toBe(200);

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-20',
        amount: -55.0,
        description: 'Super-Pharm',
        identifier: '4020',
      }),
    ]);
    const synced = await s.sync();
    const session = await s.readSession(synced.sessionIds[0]!);
    expect(session.newTransactions[0]).toMatchObject({
      payeeName: 'Super-Pharm',
      categoryId: 'cat-pharmacy',
      categorySuggestion: { source: 'payee_history' },
    });
  });
});
