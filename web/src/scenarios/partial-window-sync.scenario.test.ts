// @vitest-environment node
/**
 * Scenario — partly synced multi-window account:
 * Three requests, the second fails; the review holds the rows of the first and
 * third, the screen state names the missing dates, no check is saved, and
 * retrying fetches only the missing dates.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { advanceMinutes } from './harness/clock';
import { bankRow } from './harness/fake-scraper';
import { MAX_ACCOUNT } from './harness/run-sync';
import { GET as getSessions } from '@/app/api/sessions/route';
import { GET as getSession } from '@/app/api/sessions/[id]/route';
import { PATCH as patchRow } from '@/app/api/sessions/[id]/transaction/[rowId]/route';
import { PATCH as bulkAction } from '@/app/api/sessions/[id]/transaction/bulk/route';
import { routeRequest } from '@/lib/test-support/route-request';
import { itemAt } from '@sync/test-support';
import { initJobState, applyEvent } from '@sync/job-state';
import { mapJobStateToSnapshot } from '@/lib/sync-runner';
import { buildSyncPlan } from '@sync/sync-plan';

describe('scenario: partly synced multi-window sync', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('keeps rows of the first and third requests when the second fails, names missing dates, saves no check, and retries only missing dates', async () => {
    const checksDir = path.join(s.dataDir, 'reconcile', 'checks');
    const origFetch = s.scraper.fetchTransactions.bind(s.scraper);

    // Three 4-month windows over 2025-06-02..2026-06-01:
    //   1) 2025-06-02..2025-10-01 (succeeds)
    //   2) 2025-10-02..2026-02-01 (fails with timeout)
    //   3) 2026-02-02..2026-06-01 (succeeds)
    let callIndex = 0;
    s.scraper.fetchTransactions = async (provider, startDate, endDate, itemName) => {
      callIndex++;
      if (callIndex === 2) {
        s.scraper.calls.push({
          provider,
          startDate: startDate.toISOString(),
          endDate: endDate?.toISOString(),
          itemName,
        });
        return {
          success: false,
          errorType: 'generic',
          errorMessage: 'Request timed out',
        };
      }
      if (callIndex === 1) {
        s.scraper.set(
          'max',
          [
            bankRow({
              date: '2025-07-15',
              amount: -40,
              description: 'First window',
              identifier: 'w1-1',
            }),
          ],
          { balance: -100 }
        );
      } else {
        s.scraper.set(
          'max',
          [
            bankRow({
              date: '2026-04-10',
              amount: -60,
              description: 'Third window',
              identifier: 'w3-1',
            }),
          ],
          { balance: -100 }
        );
      }
      return origFetch(provider, startDate, endDate, itemName);
    };

    const result = await s.sync(
      s.spec({
        checksDir,
        accounts: [{ ...MAX_ACCOUNT, startDate: '2025-06-02', maxMonths: 4 }],
      })
    );

    expect(s.scraper.calls).toHaveLength(3);
    expect(result.sessionIds).toHaveLength(1);
    const sessionId = itemAt(result.sessionIds, 0);

    // Review route holds the rows of the first and third windows.
    const res = await getSession(routeRequest(`/api/sessions/${sessionId}`), {
      params: Promise.resolve({ id: sessionId }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      newTransactions: Array<{ provider: { date: string; description: string } }>;
    };
    expect(body.newTransactions.map((r) => r.provider.description)).toEqual([
      'First window',
      'Third window',
    ]);

    // No check is saved from a partly synced account.
    const checkFiles = await readdir(checksDir).catch(() => []);
    expect(checkFiles).toEqual([]);

    // Screen state folds the events into missingWindows naming the second window's dates.
    let job = initJobState('job-1', [
      { accountId: MAX_ACCOUNT.ynabAccountId, name: MAX_ACCOUNT.ynabAccountName, provider: 'max' },
    ]);
    for (const ev of result.events) {
      job = applyEvent(job, ev);
    }
    const plan = buildSyncPlan({
      mappings: [
        {
          ynabAccountId: MAX_ACCOUNT.ynabAccountId,
          ynabAccountName: MAX_ACCOUNT.ynabAccountName,
          provider: 'max',
        },
      ],
      sessions: [],
    });
    const snapshot = mapJobStateToSnapshot(plan, job);
    const firstStatus = itemAt(snapshot.statuses, 0);
    expect(firstStatus.phase).toBe('error');
    const missing = firstStatus.missingWindows;
    expect(missing).toEqual([{ start: '2025-10-02', end: '2026-02-01' }]);

    // Retrying with those missingWindows fetches ONLY the missing dates.
    advanceMinutes(1);
    s.scraper.calls.length = 0;
    s.scraper.fetchTransactions = async (provider, startDate, endDate, itemName) => {
      s.scraper.set('max', [
        bankRow({
          date: '2025-12-01',
          amount: -25,
          description: 'Second window',
          identifier: 'w2-1',
        }),
      ]);
      return origFetch(provider, startDate, endDate, itemName);
    };
    const retryResult = await s.sync(
      s.spec({
        accounts: [
          {
            ...MAX_ACCOUNT,
            startDate: '2025-10-02',
            endDate: '2026-02-01',
            maxMonths: 4,
            ...(missing ? { windows: missing, priorSessionId: sessionId } : {}),
          },
        ],
      })
    );
    expect(s.scraper.calls).toHaveLength(1);

    // What /review loads (`GET /api/sessions?waiting=1` → `GET /api/sessions/<id>`)
    // holds ALL three windows' rows: the partial sync's first and third, plus the retried second.
    const waitingRes = await getSessions(routeRequest('/api/sessions?waiting=1'));
    expect(waitingRes.status).toBe(200);
    const waitingBody = (await waitingRes.json()) as {
      waiting: Array<{ id: string }>;
    };
    expect(waitingBody.waiting).toHaveLength(1);
    const reviewSessionId = itemAt(waitingBody.waiting, 0).id;
    expect(reviewSessionId).toBe(itemAt(retryResult.sessionIds, 0));

    const reviewRes = await getSession(routeRequest(`/api/sessions/${reviewSessionId}`), {
      params: Promise.resolve({ id: reviewSessionId }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewBody = (await reviewRes.json()) as {
      categories: Array<{ categories: Array<{ id: string; name: string }> }>;
      newTransactions: Array<{
        rowId: string;
        reviewStatus: string;
        provider: { description: string };
      }>;
    };
    expect(reviewBody.newTransactions.map((r) => r.provider.description)).toEqual([
      'First window',
      'Second window',
      'Third window',
    ]);
    const rowIds = reviewBody.newTransactions.map((r) => r.rowId);
    expect(new Set(rowIds).size).toBe(3);

    // Categorize two rows, then select and approve ONLY the first row:
    // only that one row becomes approved (never two rows sharing an id).
    const flatCats = reviewBody.categories.flatMap((g) => g.categories);
    const cat =
      flatCats.find((c) => !c.name.includes('Ready to Assign') && !c.name.includes('Split')) ??
      itemAt(flatCats, 0);
    const firstRowId = itemAt(reviewBody.newTransactions, 0).rowId;
    const secondRowId = itemAt(reviewBody.newTransactions, 1).rowId;
    for (const rowId of [firstRowId, secondRowId]) {
      const catRes = await patchRow(
        routeRequest(`/api/sessions/${reviewSessionId}/transaction/${rowId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ categoryId: cat.id, categoryName: cat.name }),
        }),
        { params: Promise.resolve({ id: reviewSessionId, rowId }) }
      );
      expect(catRes.status).toBe(200);
    }

    const approveRes = await bulkAction(
      routeRequest(`/api/sessions/${reviewSessionId}/transaction/bulk`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve-selected', rowIds: [firstRowId] }),
      }),
      { params: Promise.resolve({ id: reviewSessionId }) }
    );
    expect(approveRes.status).toBe(200);

    const afterApproveRes = await getSession(routeRequest(`/api/sessions/${reviewSessionId}`), {
      params: Promise.resolve({ id: reviewSessionId }),
    });
    const afterApproveBody = (await afterApproveRes.json()) as {
      newTransactions: Array<{ rowId: string; reviewStatus: string }>;
    };
    expect(
      afterApproveBody.newTransactions
        .filter((r) => r.reviewStatus === 'approved')
        .map((r) => r.rowId)
    ).toEqual([firstRowId]);
  });

  it('refuses to merge a partial session that was superseded by an intervening sync', async () => {
    const origFetch = s.scraper.fetchTransactions.bind(s.scraper);
    let callIndex = 0;
    s.scraper.fetchTransactions = async (provider, startDate, endDate, itemName) => {
      callIndex++;
      if (callIndex === 2) {
        return { success: false, errorType: 'generic', errorMessage: 'Request timed out' };
      }
      s.scraper.set('max', [
        bankRow({
          date: callIndex === 1 ? '2025-07-15' : '2026-04-10',
          amount: -40,
          description: `Window ${callIndex}`,
          identifier: `w-${callIndex}`,
        }),
      ]);
      return origFetch(provider, startDate, endDate, itemName);
    };

    const partial = await s.sync(
      s.spec({
        accounts: [{ ...MAX_ACCOUNT, startDate: '2025-06-02', maxMonths: 4 }],
      })
    );
    const partialSessionId = itemAt(partial.sessionIds, 0);

    // Intervening sync for the same account writes a newer waiting session.
    advanceMinutes(1);
    s.scraper.fetchTransactions = async (provider, startDate, endDate, itemName) => {
      s.scraper.set('max', [
        bankRow({
          date: '2026-05-15',
          amount: -15,
          description: 'Intervening sync row',
          identifier: 'intervening-1',
        }),
      ]);
      return origFetch(provider, startDate, endDate, itemName);
    };
    const intervening = await s.sync(
      s.spec({
        accounts: [{ ...MAX_ACCOUNT, startDate: '2026-05-01' }],
      })
    );
    const interveningSessionId = itemAt(intervening.sessionIds, 0);

    // Retrying with the old partialSessionId must fail explicitly without merging.
    advanceMinutes(1);
    s.scraper.calls.length = 0;
    const retry = await s.sync(
      s.spec({
        accounts: [
          {
            ...MAX_ACCOUNT,
            startDate: '2025-10-02',
            endDate: '2026-02-01',
            maxMonths: 4,
            windows: [{ start: '2025-10-02', end: '2026-02-01' }],
            priorSessionId: partialSessionId,
          },
        ],
      })
    );

    expect(s.scraper.calls).toHaveLength(0);
    expect(retry.sessionIds).toEqual([]);
    const errEvent = retry.events.find((e) => e.type === 'account-error');
    expect(errEvent?.message).toContain('superseded');

    const waitingRes = await getSessions(routeRequest('/api/sessions?waiting=1'));
    const waitingBody = (await waitingRes.json()) as { waiting: Array<{ id: string }> };
    expect(itemAt(waitingBody.waiting, 0).id).toBe(interveningSessionId);
  });
});
