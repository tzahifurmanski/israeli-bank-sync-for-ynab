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
import { bankRow } from './harness/fake-scraper';
import { MAX_ACCOUNT } from './harness/run-sync';
import { GET as getSessions } from '@/app/api/sessions/route';
import { GET as getSession } from '@/app/api/sessions/[id]/route';
import { routeRequest } from '@/lib/test-support/route-request';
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
    const sessionId = result.sessionIds[0]!;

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
    expect(snapshot.statuses[0]?.phase).toBe('error');
    const missing = snapshot.statuses[0]!.missingWindows;
    expect(missing).toEqual([{ start: '2025-10-02', end: '2026-02-01' }]);

    // Retrying with those missingWindows fetches ONLY the missing dates.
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
            ...(missing ? { windows: missing } : {}),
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
    const reviewSessionId = waitingBody.waiting[0]!.id;
    expect(reviewSessionId).toBe(retryResult.sessionIds[0]!);

    const reviewRes = await getSession(routeRequest(`/api/sessions/${reviewSessionId}`), {
      params: Promise.resolve({ id: reviewSessionId }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewBody = (await reviewRes.json()) as {
      newTransactions: Array<{ provider: { description: string } }>;
    };
    expect(reviewBody.newTransactions.map((r) => r.provider.description)).toEqual([
      'First window',
      'Third window',
      'Second window',
    ]);
  });
});
