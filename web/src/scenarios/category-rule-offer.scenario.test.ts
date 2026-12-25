// @vitest-environment node
/**
 * Scenario: picking a category in review, accepting the "Always categorise <payee> as
 * <category>" offer (`POST /api/category-rules`), and syncing again suggests that category
 * for the same payee and sign, with `source: 'rule'` (AC-1, AC-3).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
const toastSpy = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
  })
);
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));
vi.mock('sonner', () => ({ toast: toastSpy }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { advanceMinutes } from './harness/clock';
import { SEED_SUPERPHARM_HISTORY } from './harness/fixtures';
import { patchRow, importSession } from './harness/routes';
import { SEED_CATEGORY_RULES, SEED_PROVIDER_RULES } from './harness/seeds';
import { routeRequest } from '@/lib/test-support/route-request';
import { POST as postCategoryRule } from '@/app/api/category-rules/route';
import { offerCategoryRuleForRow } from '@/hooks/use-category-rule-offer';
import type { CategoryRules } from '@sync/category-rules';
import { itemAt } from '@sync/test-support';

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
    const sessionId1 = itemAt(first.sessionIds, 0);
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
    const session2 = await s.readSession(itemAt(second.sessionIds, 0));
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
    const session = await s.readSession(itemAt(synced.sessionIds, 0));
    expect(session.newTransactions[0]).toMatchObject({
      payeeName: 'Super-Pharm',
      categoryId: 'cat-pharmacy',
      categorySuggestion: { source: 'payee_history' },
    });
  });

  it('marks a provider-rule category directive so review does not offer an ineffective Always rule', async () => {
    toastSpy.mockReset();
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    await s.writeConfig('provider-rules.json', {
      providers: {
        ...SEED_PROVIDER_RULES.providers,
        max: {
          ...SEED_PROVIDER_RULES.providers.max,
          categoryRules: [
            { descriptionPattern: 'FIXED FEE', categoryName: 'Going out/Dining Out' },
          ],
        },
      },
    });
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-20',
        amount: -30.0,
        description: 'FIXED FEE',
        identifier: '4030',
      }),
    ]);

    const synced = await s.sync();
    const session = await s.readSession(itemAt(synced.sessionIds, 0));
    const row = itemAt(session.newTransactions, 0);
    expect(row.categorySuggestion).toMatchObject({
      source: 'rule',
      ruleKind: 'provider',
    });

    // Picking a different category on a provider-directive row must not offer "Always"
    // (because the provider directive would override the convention again on the next sync).
    offerCategoryRuleForRow({
      row,
      updates: { categoryId: 'cat-groceries', categoryName: 'Groceries' },
      hasSplitSuggestion: false,
    });
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('tracks resolvedPayeeName when a provider-renamed payee is edited and does not capture an alias on import', async () => {
    toastSpy.mockReset();
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    await s.writeConfig('provider-rules.json', {
      providers: {
        ...SEED_PROVIDER_RULES.providers,
        max: {
          ...SEED_PROVIDER_RULES.providers.max,
          memoPayeeRules: { descriptionPatterns: ['GENERIC BANK TRANSFER'] },
        },
      },
    });
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-20',
        amount: -75.0,
        description: 'GENERIC BANK TRANSFER',
        memo: 'לטובת: Payee A',
        identifier: '4040',
      }),
    ]);

    const first = await s.sync();
    const sessionId1 = itemAt(first.sessionIds, 0);
    const session1 = await s.readSession(sessionId1);
    expect(session1.newTransactions[0]).toMatchObject({
      payeeName: 'Payee A',
      payeeSource: 'rule',
      payeeAutoResolved: true,
    });

    // User edits the provider-renamed payee from Payee A to Payee B and picks a category.
    await patchRow(sessionId1, 'new-1', {
      payeeName: 'Payee B',
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      reviewStatus: 'approved',
    });
    const updatedSession = await s.readSession(sessionId1);
    const editedRow = itemAt(updatedSession.newTransactions, 0);
    expect(editedRow.resolvedPayeeName).toBe('Payee A');
    expect(editedRow.payeeName).toBe('Payee B');

    // Import does NOT capture "GENERIC BANK TRANSFER -> Payee B" because payeeSource is 'rule'.
    await importSession(sessionId1);
    expect(await s.exists('config/payee-aliases.json')).toBe(false);

    // Next sync still resolves the generic description to Payee A, not Payee B.
    advanceMinutes(10);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-22',
        amount: -80.0,
        description: 'GENERIC BANK TRANSFER',
        memo: 'לטובת: Payee A',
        identifier: '4041',
      }),
    ]);
    const second = await s.sync();
    const session2 = await s.readSession(itemAt(second.sessionIds, 0));
    expect(session2.newTransactions[0]).toMatchObject({
      payeeName: 'Payee A',
      payeeSource: 'rule',
    });
  });
});
