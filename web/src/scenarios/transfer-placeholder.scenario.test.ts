// @vitest-environment node
/**
 * Scenario D + I — the transfer-placeholder matcher
 * tier (docs/reference/sync-logic.md, "Tier order"): a rule-marked transfer row
 * claims a pending YNAB transfer placeholder with a DIFFERENT amount/date (no
 * amount check — review-first, then import corrects the placeholder to bank
 * truth). I is the companion fail-loud check: a stale provider-rules transfer
 * target fails the whole run before any account is touched
 * (`src/sync/sync-cli-core.ts`'s target validation).
 *
 * Same two mocked seams as scenarios A/B/C (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { T0 } from './harness/clock';
import { SEED_POALIM_PLACEHOLDER } from './harness/fixtures';
import { POALIM_ACCOUNT } from './harness/run-sync';
import { bulk, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

const SCHED_ID = 'sched-1_2026-05-10';

describe('scenario D: rule-marked transfer claims a pending placeholder, import corrects it', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('claims a monthly transfer placeholder with a different estimated amount, then corrects it on import', async () => {
    // Arrange — a scheduled-occurrence transfer placeholder on the Poalim checking account
    // (estimated amount, English "Transfer : ..." payee) and the real Hapoalim bank row the
    // seed's transferRules (`מקס איט` → "Max - 7101 (A)") will mark as a transfer.
    s.ynab.seed(SEED_POALIM_PLACEHOLDER);
    s.scraper.set('hapoalim', [
      bankRow({
        date: '2026-05-12',
        amount: -3241.7,
        description: 'מקס איט פיננסים',
        identifier: '4001',
      }),
    ]);

    // Act 1 — sync the Poalim account.
    const result = await s.sync(s.spec({ accounts: [POALIM_ACCOUNT] }));
    const sessionId = '2026-06-01T09-00-00_hapoalim_Poalim';

    // Assert 1 — event shape, window diag, the pending-update row (review-first: NOT approved).
    expect(result.sessionIds).toEqual([sessionId]);
    expect(result.diag).toEqual(['[sync] hapoalim: 1 window (<=6mo) 2026-05-01..2026-06-01']);
    const session = await s.readSession(sessionId);
    expect(session.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 1,
      new: 0,
      skipped: 0,
    });
    expect(session.pendingUpdates).toEqual([
      {
        rowId: 'upd-1',
        provider: {
          date: '2026-05-12',
          amount: -3241.7,
          description: 'מקס איט פיננסים',
          type: 'normal',
          identifier: '4001',
        },
        ynabTransaction: {
          id: SCHED_ID,
          date: '2026-05-10',
          amount: -3000000,
          payee_name: 'Transfer : Max - 7101 (A)',
          memo: null,
          import_id: null,
          category_id: null,
          category_name: null,
          cleared: 'uncleared',
          transfer_account_id: 'aa000001-0000-4000-8000-000000000001',
        },
        payeeName: 'Transfer : Max - 7101 (A)',
        payeeAutoResolved: false,
        categorySuggestion: null,
        categoryId: null,
        categoryName: null,
        splitSuggestion: null,
        memo: null,
        bankMemo: null,
        transferPayeeId: 'tp-max',
        transferAccountId: 'aa000001-0000-4000-8000-000000000001',
        transferAccountName: 'Max - 7101 (A)',
        reviewStatus: 'pending',
      },
    ]);

    // Act 2 — approve and import.
    const approved = await bulk<{ updated: number }>(sessionId, 'approve-categorized');
    expect(approved.body).toEqual({ updated: 1 });
    const imported = await importSession<ImportRouteResponse>(sessionId);

    // Assert 2 — the exact updateTransaction call (bank-truth date/amount correcting the
    // placeholder), the ledger, and no alias file.
    expect(imported.body).toEqual({
      created: 0,
      updated: 1,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    const updateCalls = s.ynab.calls.filter((c) => c.method === 'updateTransaction');
    expect(updateCalls).toEqual([
      {
        method: 'updateTransaction',
        args: [
          'last-used',
          SCHED_ID,
          {
            payee_id: 'tp-max',
            approved: false,
            date: '2026-05-12',
            amount: -3241700,
            // The update writes bank truth, and the bank has posted it → cleared, as a create is.
            cleared: 'cleared',
          },
        ],
      },
    ]);
    expect(s.ynab.byId(SCHED_ID)).toMatchObject({
      date: '2026-05-12',
      amount: -3241700,
      payee_id: 'tp-max',
      transfer_account_id: 'aa000001-0000-4000-8000-000000000001',
      cleared: 'cleared',
    });
    const ledger = await s.readJson<{
      decisions: Array<{
        ynabAccountId: string;
        providerKey: string;
        ynabTransactionId: string;
        at: string;
      }>;
    }>('data/sync-decisions.json');
    expect(ledger.decisions).toEqual([
      {
        ynabAccountId: 'aa000003-0000-4000-8000-000000000003',
        providerKey: '4001|2026-05-12',
        ynabTransactionId: SCHED_ID,
        bankAmount: -3241700,
        at: T0,
      },
    ]);
    expect(await s.exists('config/payee-aliases.json')).toBe(false);
  });
});

describe('scenario I: a stale provider-rules transfer target fails the whole run loud', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('fails every account before syncing when a transfer target name does not resolve', async () => {
    // Arrange — a live provider-rules override naming an account that does not exist in YNAB
    // (missing the "(A)" suffix — the class of stale target docs/reference/setup-and-integrations.md
    // describes under "Provider rules").
    await s.writeConfig('provider-rules.json', {
      providers: {
        hapoalim: {
          transferRules: [{ descriptionPattern: 'מקס איט', targetAccount: 'Max - 7101' }],
        },
      },
    });
    s.scraper.set('hapoalim', [
      bankRow({
        date: '2026-05-12',
        amount: -3241.7,
        description: 'מקס איט פיננסים',
        identifier: '4001',
      }),
    ]);

    // Act — sync the Poalim account.
    const result = await s.sync(s.spec({ accounts: [POALIM_ACCOUNT] }));

    // Assert — fails loud, zero scraper calls, zero sessions written, exact YNAB call sequence.
    expect(result.events).toEqual([
      {
        v: 1,
        accountId: 'aa000003-0000-4000-8000-000000000003',
        type: 'account-error',
        errorType: 'config',
        message:
          'provider-rules: transfer target account(s) not found among open YNAB accounts: hapoalim transferRules → "Max - 7101". Fix the name in config/provider-rules.json, or rename the account in YNAB.',
      },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
    expect(s.scraper.calls).toEqual([]);
    expect(await s.listSessionFiles()).toEqual([]);
    expect(s.ynab.calls.map((c) => c.method)).toEqual([
      'getTransactions',
      'getCategories',
      'getPayees',
      'getAccounts',
    ]);
  });
});
