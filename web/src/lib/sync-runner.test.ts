import { describe, it, expect, vi } from 'vitest';
import {
  createSimulatedRunner,
  createRealSyncRunner,
  mapJobStateToSnapshot,
  isJobTerminal,
  phaseToStepIdx,
  statusAt,
  SYNC_STEPS,
  POLL_FAILURE_LIMIT,
  STATUS_POLL_TIMEOUT_MS,
  CANCEL_REQUEST_TIMEOUT_MS,
  START_REQUEST_TIMEOUT_MS,
  type SyncSnapshot,
  type SyncRunnerHandlers,
} from './sync-runner';
import type { SyncPlanItem } from '@sync/sync-plan';
import type { JobState } from '@sync/sync-events';

const item = (over: Partial<SyncPlanItem> = {}): SyncPlanItem => ({
  acct: 'a',
  name: 'A',
  provider: 'max',
  fetched: 20,
  matched: 10,
  neu: 3,
  pending: 1,
  ...over,
});

// A manual clock + scheduler so we drive ticks deterministically — no real timers.
function harness() {
  let seconds = 0;
  let cb: (() => void) | null = null;
  const runner = createSimulatedRunner({
    now: () => seconds * 1000,
    schedule: (fn) => {
      cb = fn;
      return () => {
        cb = null;
      };
    },
    intervalMs: 33,
  });
  return {
    runner,
    setSeconds: (s: number) => {
      seconds = s;
    },
    tick: () => cb?.(),
    isScheduled: () => cb !== null,
  };
}

describe('statusAt (pure step math)', () => {
  it('is queued before the account stagger begins', () => {
    expect(statusAt(item(), 1, 0.2)).toMatchObject({ phase: 'queued', stepIdx: -1, fetched: 0 });
  });

  it('reaches done with full fetched count after all steps complete', () => {
    expect(statusAt(item({ fetched: 20 }), 0, 999)).toMatchObject({
      phase: 'done',
      stepIdx: SYNC_STEPS.length,
      fetched: 20,
    });
  });

  it('ticks the fetched counter up partway through the fetch step', () => {
    // connect dur 0.7, then fetch dur 1.2 → t≈1.3 is mid-fetch (within ≈ 0.5).
    const s = statusAt(item({ fetched: 20 }), 0, 1.3);
    expect(s.phase).toBe('fetch');
    expect(s.fetched).toBeGreaterThan(0);
    expect(s.fetched).toBeLessThan(20);
  });
});

describe('createSimulatedRunner', () => {
  it('emits an initial queued snapshot, then drives to done and fires onDone exactly once', () => {
    const h = harness();
    const snaps: SyncSnapshot[] = [];
    let doneCount = 0;
    h.setSeconds(0);
    const cancel = h.runner.start([item({ acct: 'a' }), item({ acct: 'b' })], {
      onProgress: (s) => snaps.push(s),
      onDone: () => {
        doneCount += 1;
      },
      onError: () => {},
    });

    const first = snaps[0];
    expect(first).toBeDefined();
    expect(first?.statuses.every((s) => s.phase === 'queued')).toBe(true);
    expect(first?.overall).toBe(0);

    h.setSeconds(100); // well past endTime
    h.tick();
    h.tick(); // a second tick must not re-fire onDone

    const last = snaps.at(-1);
    expect(last?.statuses.every((s) => s.phase === 'done')).toBe(true);
    expect(last?.overall).toBe(100);
    expect(doneCount).toBe(1);
    expect(h.isScheduled()).toBe(false); // self-stopped past endTime + 0.8
    void cancel();
  });

  it('cancel() stops further emissions', () => {
    const h = harness();
    let emits = 0;
    h.setSeconds(0);
    const cancel = h.runner.start([item()], {
      onProgress: () => {
        emits += 1;
      },
      onDone: () => {},
      onError: () => {},
    });
    const afterStart = emits; // the initial emit
    void cancel();
    expect(h.isScheduled()).toBe(false);
    h.setSeconds(1);
    h.tick(); // cb is now null → no-op
    expect(emits).toBe(afterStart);
  });
});

describe('createSimulatedRunner — durations', () => {
  it('gives each finished account its simulated duration, and the run its elapsed time once all are done', () => {
    const h = harness();
    const snaps: SyncSnapshot[] = [];
    h.setSeconds(0);
    h.runner.start([item({ acct: 'a' }), item({ acct: 'b' })], {
      onProgress: (s) => snaps.push(s),
      onDone: () => {},
      onError: () => {},
    });
    expect(snaps[0]?.elapsedMs).toBeUndefined();
    expect(snaps[0]?.statuses[0]).not.toHaveProperty('durationMs');

    h.setSeconds(10);
    h.tick();
    const last = snaps.at(-1);
    expect(last?.elapsedMs).toBe(10_000);
    const stepTotalMs = SYNC_STEPS.reduce((sum, s) => sum + s.dur, 0) * 1000;
    expect(last?.statuses.map((s) => s.durationMs)).toEqual([stepTotalMs, stepTotalMs]);
  });

  it('stamps every snapshot with the wall-clock time the run started', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-15T20:00:00.000Z'));
      const h = harness();
      const snaps: SyncSnapshot[] = [];
      h.setSeconds(0);
      h.runner.start([item()], {
        onProgress: (s) => snaps.push(s),
        onDone: () => {},
        onError: () => {},
      });
      vi.setSystemTime(new Date('2026-11-15T20:00:02.000Z'));
      h.setSeconds(2);
      h.tick();
      const startedAt = Date.parse('2026-11-15T20:00:00.000Z');
      expect(snaps.length).toBeGreaterThan(1);
      expect(snaps.map((s) => s.startedAt)).toEqual(snaps.map(() => startedAt));
    } finally {
      vi.useRealTimers();
    }
  });
});

const job = (over: Partial<JobState> = {}): JobState => ({
  jobId: 'j1',
  status: 'running',
  accounts: [
    { accountId: 'a', name: 'A', provider: 'max', phase: 'fetch', fetched: 5 },
    { accountId: 'b', name: 'B', provider: 'visaCal', phase: 'queued', fetched: 0 },
  ],
  ...over,
});

describe('mapJobStateToSnapshot', () => {
  it('carries an account waiting for its bank’s pause, and how long, with no step started', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'visaCal',
            phase: 'waiting',
            fetched: 0,
            waitMs: 45_000,
          },
        ],
      })
    );
    expect(snap.statuses[0]).toEqual({ phase: 'waiting', stepIdx: -1, fetched: 0, waitMs: 45_000 });
    expect(snap.overall).toBe(0);
  });

  it('carries when the pause ends while the account waits, and drops it once its first step starts', () => {
    const waiting = { accountId: 'a', name: 'A', provider: 'visaCal', fetched: 0, waitMs: 45_000 };
    const wait = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({ accounts: [{ ...waiting, phase: 'waiting', waitUntil: 1_045_000 }] })
    );
    expect(wait.statuses[0]?.waitUntil).toBe(1_045_000);

    const started = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({ accounts: [{ ...waiting, phase: 'connect', waitUntil: 1_045_000 }] })
    );
    expect(started.statuses[0]).not.toHaveProperty('waitUntil');
    expect(started.statuses[0]).not.toHaveProperty('waitMs');
  });

  it('maps in plan order regardless of JobState account order', () => {
    const plan = [item({ acct: 'a' }), item({ acct: 'b' })];
    const snap = mapJobStateToSnapshot(
      plan,
      job({
        accounts: [
          { accountId: 'b', name: 'B', provider: 'visaCal', phase: 'done', fetched: 9 },
          { accountId: 'a', name: 'A', provider: 'max', phase: 'fetch', fetched: 5 },
        ],
      })
    );
    expect(snap.statuses[0]?.phase).toBe('fetch'); // a
    expect(snap.statuses[1]?.phase).toBe('done'); // b
  });

  it('carries fetched + real counts and maps phase → stepIdx', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'max',
            phase: 'done',
            fetched: 12,
            matched: 8,
            neu: 3,
            pending: 1,
          },
        ],
      })
    );
    expect(snap.statuses[0]).toMatchObject({
      phase: 'done',
      stepIdx: SYNC_STEPS.length,
      fetched: 12,
      matched: 8,
      neu: 3,
      pending: 1,
    });
  });

  it('carries a per-account error message', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'max',
            phase: 'error',
            fetched: 0,
            error: { type: 'blocked', message: 'HTTP 429' },
          },
        ],
      })
    );
    expect(snap.statuses[0]?.phase).toBe('error');
    expect(snap.statuses[0]?.error).toBe('HTTP 429');
    expect(snap.statuses[0]?.errorType).toBe('blocked');
  });

  it('carries the classified errorType alongside the error message (tokenExpired)', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'oneZero',
            phase: 'error',
            fetched: 0,
            error: { type: 'tokenExpired', message: 'Invalid otpLongTermToken' },
          },
        ],
      })
    );
    expect(snap.statuses[0]?.error).toBe('Invalid otpLongTermToken');
    expect(snap.statuses[0]?.errorType).toBe('tokenExpired');
  });

  it('omits error and errorType on an account without a failure', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' })],
      job({
        accounts: [{ accountId: 'a', name: 'A', provider: 'max', phase: 'done', fetched: 3 }],
      })
    );
    expect(snap.statuses[0]).not.toHaveProperty('error');
    expect(snap.statuses[0]).not.toHaveProperty('errorType');
  });

  it('treats a plan account missing from the job as queued', () => {
    const snap = mapJobStateToSnapshot([item({ acct: 'a' }), item({ acct: 'ghost' })], job());
    expect(snap.statuses[1]).toMatchObject({ phase: 'queued', stepIdx: -1, fetched: 0 });
  });

  it('computes overall as the average per-account progress fraction', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' }), item({ acct: 'b' })],
      job({
        accounts: [
          { accountId: 'a', name: 'A', provider: 'max', phase: 'done', fetched: 1 },
          { accountId: 'b', name: 'B', provider: 'visaCal', phase: 'queued', fetched: 0 },
        ],
      })
    );
    expect(snap.overall).toBe(50); // (1 + 0) / 2
  });
});

describe('mapJobStateToSnapshot — a job-level error (DECISIONS #122)', () => {
  const ERROR = { type: 'config' as const, message: 'config/accounts.json is missing. Copy …' };

  it('paints every planned row from it when the job carries no accounts, and passes it on', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' }), item({ acct: 'b' })],
      job({ status: 'error', accounts: [], error: ERROR })
    );

    const row = {
      phase: 'error',
      stepIdx: SYNC_STEPS.length,
      fetched: 0,
      error: ERROR.message,
      errorType: 'config',
      jobId: job().jobId,
    };
    expect(snap.statuses).toEqual([row, row]);
    expect(snap.jobId).toBe(job().jobId);
    expect(snap.overall).toBe(100);
    expect(snap.jobError).toEqual(ERROR);
  });

  it('keeps an account the job does carry as the job reports it', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' }), item({ acct: 'b' })],
      job({
        status: 'error',
        error: ERROR,
        accounts: [{ accountId: 'a', name: 'A', provider: 'max', phase: 'done', fetched: 4 }],
      })
    );

    expect(snap.statuses[0]).toMatchObject({ phase: 'done', fetched: 4 });
    expect(snap.statuses[1]).toMatchObject({ phase: 'error', errorType: 'config' });
  });

  it('without one, a planned row the job does not carry stays queued', () => {
    const snap = mapJobStateToSnapshot([item({ acct: 'a' })], job({ accounts: [] }));

    expect(snap.statuses[0]).toEqual({ phase: 'queued', stepIdx: -1, fetched: 0 });
    expect(snap).not.toHaveProperty('jobError');
  });
});

describe('mapJobStateToSnapshot — durations', () => {
  it('carries each finished account’s duration and the job’s elapsed time once it ended', () => {
    const snap = mapJobStateToSnapshot(
      [item({ acct: 'a' }), item({ acct: 'b' })],
      job({
        status: 'done',
        startedAt: 1_000,
        finishedAt: 162_000,
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'max',
            phase: 'done',
            fetched: 5,
            durationMs: 65_000,
          },
          { accountId: 'b', name: 'B', provider: 'visaCal', phase: 'done', fetched: 0 },
        ],
      })
    );
    expect(snap.statuses[0]?.durationMs).toBe(65_000);
    expect(snap.statuses[1]).not.toHaveProperty('durationMs');
    expect(snap.elapsedMs).toBe(161_000);
  });

  it("carries the server's log file, and nothing when the server named none (DECISIONS #125)", () => {
    const plan = [item({ acct: 'a' })];
    expect(mapJobStateToSnapshot(plan, job({ logFile: 'data/logs/events.jsonl' })).logFile).toBe(
      'data/logs/events.jsonl'
    );
    expect(mapJobStateToSnapshot(plan, job({}))).not.toHaveProperty('logFile');
  });

  it('has no elapsed time while the job is still running', () => {
    expect(
      mapJobStateToSnapshot([item({ acct: 'a' })], job({ startedAt: 1_000 }))
    ).not.toHaveProperty('elapsedMs');
  });

  it('carries when the job started, running or ended, so the screen can count from it', () => {
    expect(mapJobStateToSnapshot([item({ acct: 'a' })], job({ startedAt: 1_000 })).startedAt).toBe(
      1_000
    );
    expect(
      mapJobStateToSnapshot(
        [item({ acct: 'a' })],
        job({ status: 'done', startedAt: 1_000, finishedAt: 9_000 })
      ).startedAt
    ).toBe(1_000);
  });

  it('has no start time when the server stamped none', () => {
    expect(mapJobStateToSnapshot([item({ acct: 'a' })], job())).not.toHaveProperty('startedAt');
  });
});

describe('phaseToStepIdx / isJobTerminal', () => {
  it('maps phases to step indices', () => {
    expect(phaseToStepIdx('queued')).toBe(-1);
    expect(phaseToStepIdx('fetch')).toBe(1);
    expect(phaseToStepIdx('done')).toBe(SYNC_STEPS.length);
    expect(phaseToStepIdx('error')).toBe(SYNC_STEPS.length);
  });
  it('detects terminal job statuses', () => {
    expect(isJobTerminal(job({ status: 'running' }))).toBe(false);
    expect(isJobTerminal(job({ status: 'done' }))).toBe(true);
    expect(isJobTerminal(job({ status: 'cancelled' }))).toBe(true);
    expect(isJobTerminal(job({ status: 'error' }))).toBe(true);
  });
});

const jsonRes = (body: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: async () => body }) as unknown as Response;
/** For tests that care about the wire, not the callbacks. Spread it to override one. */
const NOOP_HANDLERS: SyncRunnerHandlers = {
  onProgress: () => {},
  onDone: () => {},
  onError: () => {},
};
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('createRealSyncRunner', () => {
  it('starts a job, polls status, maps snapshots, and fires onDone on terminal', async () => {
    const plan = [item({ acct: 'a' })];
    const statuses: JobState[] = [
      job({
        status: 'running',
        accounts: [{ accountId: 'a', name: 'A', provider: 'max', phase: 'fetch', fetched: 4 }],
      }),
      job({
        status: 'done',
        accounts: [
          {
            accountId: 'a',
            name: 'A',
            provider: 'max',
            phase: 'done',
            fetched: 9,
            neu: 2,
            pending: 0,
          },
        ],
      }),
    ];
    let pollIdx = 0;
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') return jsonRes({ jobId: 'j1' });
      if (u.startsWith('/api/sync/status'))
        return jsonRes(statuses[Math.min(pollIdx++, statuses.length - 1)]);
      return jsonRes({}, false);
    });
    const { schedule, fire, isScheduled } = manualSchedule();
    const snaps: SyncSnapshot[] = [];
    let doneCount = 0;
    const runner = createRealSyncRunner({ fetcher: fetcher, schedule, pollMs: 0 });
    runner.start(plan, {
      onProgress: (s) => snaps.push(s),
      onDone: () => {
        doneCount += 1;
      },
      onError: () => {},
    });

    expect(snaps[0]?.statuses[0]?.phase).toBe('queued'); // immediate paint
    await flush(); // POST → jobId → first poll (running)
    expect(fetcher).toHaveBeenCalledWith('/api/sync', expect.objectContaining({ method: 'POST' }));
    expect(snaps.at(-1)?.statuses[0]?.phase).toBe('fetch');
    expect(isScheduled()).toBe(true);

    await fire(); // trigger the 2nd poll (done)
    expect(doneCount).toBe(1);
    expect(snaps.at(-1)?.statuses[0]).toMatchObject({ phase: 'done', neu: 2 });
  });

  // Shared start-POST harness for the months-body tests: terminal status on the
  // first poll so the runner never reschedules.
  function postBodyHarness() {
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') return jsonRes({ jobId: 'j1' });
      if (u.startsWith('/api/sync/status')) return jsonRes(job({ status: 'done' }));
      return jsonRes({}, false);
    });
    const postBody = (): unknown => {
      const call = fetcher.mock.calls.find(
        ([u, init]) => u === '/api/sync' && init?.method === 'POST'
      );
      return JSON.parse((call?.[1] as RequestInit).body as string);
    };
    const schedule = (): (() => void) => () => {};
    return { fetcher, schedule, postBody };
  }

  it('forwards months in the POST body when built with { months }', async () => {
    const { fetcher, schedule, postBody } = postBodyHarness();
    const runner = createRealSyncRunner({
      fetcher: fetcher,
      schedule,
      pollMs: 0,
      months: 3,
    });
    runner.start([item({ acct: 'a' })], NOOP_HANDLERS);
    await flush();
    expect(postBody()).toEqual({ accountIds: ['a'], months: 3 });
  });

  it('omits the months key entirely when no months dep is set (server default)', async () => {
    const { fetcher, schedule, postBody } = postBodyHarness();
    const runner = createRealSyncRunner({ fetcher: fetcher, schedule, pollMs: 0 });
    runner.start([item({ acct: 'a' })], NOOP_HANDLERS);
    await flush();
    expect(postBody()).toEqual({ accountIds: ['a'] }); // toEqual is exact — no months key
  });

  describe('a balance check (kind: check)', () => {
    /** The start POSTs a fetcher saw: the URL and the parsed JSON body. */
    const startPosts = (calls: ReadonlyArray<ReadonlyArray<unknown>>) =>
      calls.flatMap(([url, init]) => {
        const req = init as RequestInit | undefined;
        return req?.method === 'POST' && typeof req.body === 'string'
          ? [{ url, body: JSON.parse(req.body) as unknown }]
          : [];
      });

    it('a check runner starts at /api/reconcile/check with accountIds only', async () => {
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/reconcile/check' && init?.method === 'POST')
          return jsonRes({ jobId: 'j1' });
        if (u.startsWith('/api/sync/status')) return jsonRes(job({ status: 'done' }));
        return jsonRes({}, false);
      });
      const runner = createRealSyncRunner({
        fetcher,
        schedule: () => () => {},
        pollMs: 0,
        kind: 'check',
        months: 3,
      });
      runner.start([item({ acct: 'a' })], NOOP_HANDLERS);
      await flush();
      expect(startPosts(fetcher.mock.calls)).toEqual([
        { url: '/api/reconcile/check', body: { accountIds: ['a'] } },
      ]);
    });

    it('a check runner does not attach to a sync', async () => {
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/reconcile/check' && init?.method === 'POST')
          return jsonRes(
            { error: 'A sync is already running', jobId: 'j-sync', kind: 'sync' },
            false,
            409
          );
        return jsonRes({}, false);
      });
      const errors: string[] = [];
      const runner = createRealSyncRunner({ fetcher, schedule: () => () => {}, kind: 'check' });
      runner.start([item({ acct: 'a' })], { ...NOOP_HANDLERS, onError: (m) => errors.push(m) });
      await flush();
      expect(errors).toEqual(['A sync is already running']);
      expect(fetcher.mock.calls.some(([u]) => String(u).startsWith('/api/sync/status'))).toBe(
        false
      );
    });

    it('attachJobId polls status directly and never POSTs /api/sync or /api/reconcile/check', async () => {
      const fetcher = vi.fn(async (u: string): Promise<Response> => {
        if (u === '/api/sync/status?job=job-42') {
          return jsonRes(job({ jobId: 'job-42', status: 'done' }));
        }
        return jsonRes({}, false);
      });
      const done = vi.fn();
      const runner = createRealSyncRunner({
        fetcher,
        schedule: () => () => {},
        pollMs: 0,
        attachJobId: 'job-42',
      });
      runner.start([item({ acct: 'a' })], { ...NOOP_HANDLERS, onDone: done });
      await flush();
      expect(done).toHaveBeenCalledTimes(1);
      expect(startPosts(fetcher.mock.calls)).toEqual([]);
      expect(fetcher.mock.calls.map(([u]) => u)).toEqual(['/api/sync/status?job=job-42']);
    });

    it('observer cleanup on unmount stops polling without cancelling the job, while explicit cancel POSTs cancel', async () => {
      const cancelSchedule = vi.fn();
      const fetcher = vi.fn(async (u: string): Promise<Response> => {
        if (u === '/api/sync/status?job=job-42') {
          return jsonRes(job({ jobId: 'job-42', status: 'running' }));
        }
        if (u === '/api/sync/cancel?job=job-42') {
          return jsonRes({ cancelled: true });
        }
        return jsonRes({}, false);
      });
      const runner = createRealSyncRunner({
        fetcher,
        schedule: () => cancelSchedule,
        pollMs: 500,
        attachJobId: 'job-42',
      });
      const stop = runner.start([item({ acct: 'a' })], NOOP_HANDLERS);
      await flush();

      const outcome = await stop();
      expect(outcome).toBe('cancelled');
      expect(cancelSchedule).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls.some(([u]) => String(u).includes('/api/sync/cancel'))).toBe(false);

      // Explicit user stop on an attached runner still cancels the job on the server.
      const runner2 = createRealSyncRunner({
        fetcher,
        schedule: () => () => {},
        pollMs: 500,
        attachJobId: 'job-42',
      });
      const stop2 = runner2.start([item({ acct: 'a' })], NOOP_HANDLERS);
      await flush();
      const explicitOutcome = await stop2({ evenBeforeStart: true });
      expect(explicitOutcome).toBe('cancelled');
      expect(fetcher.mock.calls.filter(([u]) => u === '/api/sync/cancel?job=job-42')).toHaveLength(
        1
      );
    });

    it('a check runner attaches to a running check', async () => {
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/reconcile/check' && init?.method === 'POST')
          return jsonRes({ error: 'x', jobId: 'j-check', kind: 'check' }, false, 409);
        if (u.startsWith('/api/sync/status?job=j-check')) return jsonRes(job({ status: 'done' }));
        return jsonRes({}, false);
      });
      const errors: string[] = [];
      let done = 0;
      const runner = createRealSyncRunner({ fetcher, schedule: () => () => {}, kind: 'check' });
      runner.start([item({ acct: 'a' })], {
        ...NOOP_HANDLERS,
        onDone: () => (done += 1),
        onError: (m) => errors.push(m),
      });
      await flush();
      expect(errors).toEqual([]);
      expect(done).toBe(1);
    });

    it('a sync runner does not attach to a running check', async () => {
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/sync' && init?.method === 'POST')
          return jsonRes({ error: 'x', jobId: 'j-check', kind: 'check' }, false, 409);
        return jsonRes({}, false);
      });
      const errors: string[] = [];
      const runner = createRealSyncRunner({ fetcher, schedule: () => () => {} });
      runner.start([item({ acct: 'a' })], { ...NOOP_HANDLERS, onError: (m) => errors.push(m) });
      await flush();
      expect(errors).toEqual(['A balance check is already running']);
    });

    it('retry reposts the same kind', async () => {
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/reconcile/check' && init?.method === 'POST')
          return jsonRes({ jobId: 'j1' });
        if (u.startsWith('/api/sync/status')) return jsonRes(job({ status: 'done' }));
        return jsonRes({}, false);
      });
      const runner = createRealSyncRunner({
        fetcher,
        schedule: () => () => {},
        kind: 'check',
      });
      runner.start([item({ acct: 'a' })], NOOP_HANDLERS);
      await flush();
      runner.start([item({ acct: 'b' })], NOOP_HANDLERS); // what the screen's Retry does
      await flush();
      expect(startPosts(fetcher.mock.calls)).toEqual([
        { url: '/api/reconcile/check', body: { accountIds: ['a'] } },
        { url: '/api/reconcile/check', body: { accountIds: ['b'] } },
      ]);
    });
  });

  it('cancel() POSTs cancel and stops polling', async () => {
    const plan = [item({ acct: 'a' })];
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') return jsonRes({ jobId: 'j1' });
      if (u.startsWith('/api/sync/status')) return jsonRes(job({ status: 'running' }));
      return jsonRes({ cancelled: true });
    });
    const { schedule, isScheduled } = manualSchedule();
    const runner = createRealSyncRunner({ fetcher: fetcher, schedule, pollMs: 0 });
    const cancel = runner.start(plan, NOOP_HANDLERS);
    await flush(); // POST + first poll → jobId set, next poll scheduled
    void cancel();
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining('/api/sync/cancel'),
      expect.objectContaining({ method: 'POST' })
    );
    expect(isScheduled()).toBe(false); // schedule canceller cleared the pending poll
  });

  /** A fetcher whose POST answers with `post` and whose status polls answer with `status` (all the same). */
  function fetcherFor(post: Response | Error, status: Response | Error) {
    return vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') {
        if (post instanceof Error) throw post;
        return post;
      }
      if (u.startsWith('/api/sync/status')) {
        if (status instanceof Error) throw status;
        return status;
      }
      return jsonRes({ cancelled: true });
    });
  }

  function manualSchedule() {
    let scheduled: (() => void) | null = null;
    const schedule = (cb: () => void): (() => void) => {
      scheduled = cb;
      return () => {
        scheduled = null;
      };
    };
    const fire = async () => {
      const cb = scheduled;
      scheduled = null;
      cb?.();
      await flush();
    };
    return { schedule, fire, isScheduled: () => scheduled !== null };
  }

  it.each([
    [
      'a 403 with a server message',
      jsonRes({ error: 'cross-origin request rejected' }, false, 403),
      'Sync could not start (HTTP 403): cross-origin request rejected',
    ],
    [
      'a 500 without a usable body',
      jsonRes(null, false, 500),
      'Sync could not start (HTTP 500): no details',
    ],
    [
      'a 200 with no job id',
      jsonRes({}, true, 200),
      'Sync could not start: the server returned no job id',
    ],
    [
      'a 409 without a job id to attach to',
      jsonRes({ error: 'A sync is already running' }, false, 409),
      'Sync could not start (HTTP 409): A sync is already running',
    ],
  ])(
    'a failed start (%s) fires onError, paints every account as error, never polls, never fires onDone',
    async (_label, post, message) => {
      const plan = [item({ acct: 'a' }), item({ acct: 'b' })];
      const fetcher = fetcherFor(post, jsonRes(job({ status: 'running' })));
      const { schedule, isScheduled } = manualSchedule();
      const snaps: SyncSnapshot[] = [];
      const errors: string[] = [];
      let doneCount = 0;
      createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start(plan, {
        onProgress: (s) => snaps.push(s),
        onDone: () => {
          doneCount += 1;
        },
        onError: (m) => errors.push(m),
      });
      await flush();

      expect(errors).toEqual([message]);
      expect(doneCount).toBe(0);
      expect(snaps.at(-1)?.statuses).toEqual([
        { phase: 'error', stepIdx: SYNC_STEPS.length, fetched: 0, error: message },
        { phase: 'error', stepIdx: SYNC_STEPS.length, fetched: 0, error: message },
      ]);
      expect(fetcher).not.toHaveBeenCalledWith(expect.stringContaining('/api/sync/status'));
      expect(isScheduled()).toBe(false);
    }
  );

  it('a network failure on the start POST fires onError with a no-server message', async () => {
    const fetcher = fetcherFor(new TypeError('Failed to fetch'), jsonRes(job()));
    const { schedule } = manualSchedule();
    const errors: string[] = [];
    createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: () => {},
      onDone: () => {},
      onError: (m) => errors.push(m),
    });
    await flush();

    expect(errors).toEqual(['Sync could not start: the server did not respond']);
  });

  it('a 409 carrying a jobId ATTACHES to the running job: polls it and completes normally, no onError', async () => {
    const fetcher = fetcherFor(
      jsonRes({ error: 'A sync is already running', jobId: 'j-running' }, false, 409),
      jsonRes(job({ status: 'done' }))
    );
    const { schedule } = manualSchedule();
    const errors: string[] = [];
    let doneCount = 0;
    createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: () => {},
      onDone: () => {
        doneCount += 1;
      },
      onError: (m) => errors.push(m),
    });
    await flush();

    const statusCall = fetcher.mock.calls.find(([u]) => u === '/api/sync/status?job=j-running');
    expect(statusCall?.[1]?.signal).toBeInstanceOf(AbortSignal); // every poll carries its deadline
    expect(doneCount).toBe(1);
    expect(errors).toEqual([]);
  });

  it(`gives up after ${POLL_FAILURE_LIMIT} consecutive failed polls: onError(/lost contact/), no further poll scheduled`, async () => {
    const fetcher = fetcherFor(
      jsonRes({ jobId: 'j1' }),
      jsonRes({ error: 'job not found' }, false, 404)
    );
    const { schedule, fire, isScheduled } = manualSchedule();
    const errors: string[] = [];
    let doneCount = 0;
    createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: () => {},
      onDone: () => {
        doneCount += 1;
      },
      onError: (m) => errors.push(m),
    });
    await flush(); // POST + poll #1 (fails) → poll #2 scheduled

    for (let i = 1; i < POLL_FAILURE_LIMIT; i++) {
      expect(errors).toEqual([]);
      expect(isScheduled()).toBe(true);
      await fire();
    }

    expect(errors).toEqual([
      `Lost contact with the sync job after ${POLL_FAILURE_LIMIT} failed status checks — it may still be running; check the server terminal`,
    ]);
    expect(isScheduled()).toBe(false);
    expect(doneCount).toBe(0);
  });

  it('a successful poll resets the failure count', async () => {
    let calls = 0;
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') return jsonRes({ jobId: 'j1' });
      calls += 1;
      // polls 1-4 fail, poll 5 succeeds (running), polls 6-9 fail again — never five in a row
      return calls === POLL_FAILURE_LIMIT
        ? jsonRes(job({ status: 'running' }))
        : jsonRes({ error: 'job not found' }, false, 404);
    });
    const { schedule, fire, isScheduled } = manualSchedule();
    const errors: string[] = [];
    createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: () => {},
      onDone: () => {},
      onError: (m) => errors.push(m),
    });
    await flush();
    for (let i = 0; i < 2 * POLL_FAILURE_LIMIT - 2; i++) await fire();

    expect(calls).toBe(2 * POLL_FAILURE_LIMIT - 1);
    expect(errors).toEqual([]);
    expect(isScheduled()).toBe(true);
  });

  it('cancel() after the job reached a terminal status does not POST cancel', async () => {
    const fetcher = fetcherFor(jsonRes({ jobId: 'j1' }), jsonRes(job({ status: 'done' })));
    const { schedule } = manualSchedule();
    const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start(
      [item()],
      NOOP_HANDLERS
    );
    await flush(); // POST + first poll → terminal → onDone

    void cancel();

    expect(fetcher).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/sync/cancel'),
      expect.anything()
    );
  });

  it('cancel() after LOSING contact still POSTs a best-effort cancel — the job may well be running', async () => {
    const fetcher = fetcherFor(
      jsonRes({ jobId: 'j1' }),
      jsonRes({ error: 'job not found' }, false, 404)
    );
    const { schedule, fire } = manualSchedule();
    const errors: string[] = [];
    const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: () => {},
      onDone: () => {},
      onError: (m) => errors.push(m),
    });
    await flush();
    for (let i = 1; i < POLL_FAILURE_LIMIT; i++) await fire();
    expect(errors).toHaveLength(1); // gave up

    void cancel();

    expect(fetcher).toHaveBeenCalledWith(
      '/api/sync/cancel?job=j1',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('a poll that resolves after cancel() emits nothing — no onProgress, no onDone', async () => {
    let resolveStatus!: (res: Response) => void;
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') return jsonRes({ jobId: 'j1' });
      if (u.startsWith('/api/sync/status')) {
        return new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        });
      }
      return jsonRes({ cancelled: true });
    });
    const { schedule } = manualSchedule();
    const snaps: SyncSnapshot[] = [];
    let doneCount = 0;
    const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: (s) => snaps.push(s),
      onDone: () => {
        doneCount += 1;
      },
      onError: () => {},
    });
    await flush(); // POST done; the first status poll is now pending
    const emittedBeforeCancel = snaps.length;

    void cancel();
    resolveStatus(jsonRes(job({ status: 'done' })));
    await flush();

    expect(doneCount).toBe(0);
    expect(snaps).toHaveLength(emittedBeforeCancel);
  });

  it('a start POST that fails after cancel() emits nothing — no error snapshot, no onError', async () => {
    let rejectPost!: (err: Error) => void;
    const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          rejectPost = reject;
        });
      }
      return jsonRes({ cancelled: true });
    });
    const { schedule } = manualSchedule();
    const snaps: SyncSnapshot[] = [];
    const errors: string[] = [];
    const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
      onProgress: (s) => snaps.push(s),
      onDone: () => {},
      onError: (m) => errors.push(m),
    });
    await flush(); // the POST is pending
    const emittedBeforeCancel = snaps.length;

    void cancel();
    rejectPost(new TypeError('Failed to fetch'));
    await flush();

    expect(errors).toEqual([]);
    expect(snaps).toHaveLength(emittedBeforeCancel);
  });

  it.each<[string, () => Promise<Response>, string]>([
    ['the server stopped the job', async () => jsonRes({ cancelled: true }), 'cancelled'],
    ['the job was already over', async () => jsonRes({ cancelled: false }), 'finished'],
    ['the server answered an error', async () => jsonRes({ error: 'x' }, false, 500), 'failed'],
    ['no server answered', () => Promise.reject(new TypeError('Failed to fetch')), 'failed'],
  ])('cancel() says how it ended: %s', async (_name, answer, outcome) => {
    const fetcher = vi.fn((u: string): Promise<Response> => {
      if (u.startsWith('/api/sync/cancel')) return answer();
      return Promise.resolve(jsonRes(u === '/api/sync' ? { jobId: 'j1' } : job({})));
    });
    const { schedule } = manualSchedule();
    const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start(
      [item()],
      NOOP_HANDLERS
    );
    await flush();

    const first = cancel({ evenBeforeStart: true });
    expect(await first).toBe(outcome);
    expect(await cancel()).toBe(outcome); // the unmount after it: the same answer, no second POST
    expect(fetcher.mock.calls.filter(([u]) => u.startsWith('/api/sync/cancel'))).toHaveLength(1);
  });

  it.each<[string, Response, RegExp]>([
    [
      'a refusal',
      new Response('{"error":"Acknowledge the notice first"}', { status: 428 }),
      /^Sync could not start \(HTTP 428\): Acknowledge the notice first$/,
    ],
    [
      'a failure',
      new Response('{"error":"Failed to start sync"}', { status: 500 }),
      /^Sync could not start \(HTTP 500\): Failed to start sync, reference [0-9a-f]{8}$/,
    ],
  ])(
    'a start that fails names a reference unless the server worded a refusal: %s',
    async (_name, answer, expected) => {
      vi.stubGlobal('fetch', () => Promise.resolve(answer));
      const errors: string[] = [];
      createRealSyncRunner().start([item()], { ...NOOP_HANDLERS, onError: (m) => errors.push(m) });
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      vi.unstubAllGlobals();
      expect(errors[0]).toMatch(expected);
    }
  );

  describe('a cancel that lands while the start POST is still in flight', () => {
    const pendingStart = () => {
      let resolvePost!: (res: Response) => void;
      const fetcher = vi.fn(async (u: string, init?: RequestInit): Promise<Response> => {
        if (u === '/api/sync' && init?.method === 'POST') {
          return new Promise<Response>((resolve) => {
            resolvePost = resolve;
          });
        }
        return jsonRes({ cancelled: true });
      });
      const { schedule } = manualSchedule();
      const cancel = createRealSyncRunner({ fetcher, schedule, pollMs: 0 }).start([item()], {
        onProgress: () => {},
        onDone: () => {},
        onError: () => {},
      });
      const urls = () => fetcher.mock.calls.map(([u]) => u);
      return { cancel, urls, resolvePost: (res: Response) => resolvePost(res) };
    };

    it.each<[string, Response, string]>([
      ['the job started and was cancelled', jsonRes({ jobId: 'j1' }), 'cancelled'],
      ['the start was refused', jsonRes({ error: 'x' }, false, 400), 'cancelled'],
      [
        'another kind of job runs',
        jsonRes({ jobId: 'c1', kind: 'check' }, false, 409),
        'cancelled',
      ],
      ['the start failed', jsonRes({ error: 'x' }, false, 500), 'failed'],
      ['no job id came back', jsonRes({}), 'failed'],
    ])('settles once the start has: %s', async (_name, started, outcome) => {
      const { cancel, resolvePost } = pendingStart();
      await flush();
      const ended = cancel({ evenBeforeStart: true });
      resolvePost(started);
      await expect(ended).resolves.toBe(outcome);
    });

    it('{ evenBeforeStart } (the Cancel sync button) POSTs cancel for the job id once it arrives, and never polls', async () => {
      const { cancel, urls, resolvePost } = pendingStart();
      await flush(); // the POST is pending — no job id yet

      void cancel({ evenBeforeStart: true });
      expect(urls()).toEqual(['/api/sync']); // nothing to cancel yet
      resolvePost(jsonRes({ jobId: 'j 1' }));
      await flush();

      expect(urls()).toEqual(['/api/sync', '/api/sync/cancel?job=j%201']);
    });

    it('a 409 attach after { evenBeforeStart } cancels the attached job too', async () => {
      const { cancel, urls, resolvePost } = pendingStart();
      await flush();

      void cancel({ evenBeforeStart: true });
      resolvePost(jsonRes({ jobId: 'j2', error: 'already running' }, false, 409));
      await flush();

      expect(urls()).toEqual(['/api/sync', '/api/sync/cancel?job=j2']);
    });

    it('a plain cancel() (effect cleanup) sends no cancel — a Strict-Mode remount attaches to that job via the 409', async () => {
      const { cancel, urls, resolvePost } = pendingStart();
      await flush();

      void cancel();
      resolvePost(jsonRes({ jobId: 'j1' }));
      await flush();

      expect(urls()).toEqual(['/api/sync']);
    });

    it('{ evenBeforeStart } after a cancel() already ran is a no-op (idempotent)', async () => {
      const { cancel, urls, resolvePost } = pendingStart();
      await flush();

      void cancel();
      void cancel({ evenBeforeStart: true });
      resolvePost(jsonRes({ jobId: 'j1' }));
      await flush();

      expect(urls()).toEqual(['/api/sync']);
    });
  });
});

// A request that never settles used to count as nothing: `POLL_FAILURE_LIMIT` counts SETTLED
// failures only, so a stalled connection never reached "Lost contact". These use tiny real
// timeouts (the runner's own timers); the polling cadence is a zero-delay real timer.
describe('createRealSyncRunner — requests that never settle', () => {
  const immediately = (cb: () => void): (() => void) => {
    const id = setTimeout(cb, 0);
    return () => clearTimeout(id);
  };
  const neverSettles = (): Promise<Response> => new Promise<Response>(() => {});

  it('exposes timeouts: polls and cancel 15 s, the start comfortably above a dying worker’s wait', () => {
    expect(STATUS_POLL_TIMEOUT_MS).toBe(15_000);
    expect(CANCEL_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(START_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(20_000);
  });

  it(`${POLL_FAILURE_LIMIT} timed-out status polls report the same "lost contact" outcome as rejected ones`, async () => {
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn((u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') {
        return Promise.resolve(jsonRes({ jobId: 'j1' }));
      }
      if (init?.signal) signals.push(init.signal);
      return neverSettles();
    });
    const errors: string[] = [];
    let doneCount = 0;

    createRealSyncRunner({
      fetcher,
      schedule: immediately,
      pollMs: 0,
      pollTimeoutMs: 15,
    }).start([item()], {
      onProgress: () => {},
      onDone: () => {
        doneCount += 1;
      },
      onError: (m) => errors.push(m),
    });

    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 2000 });
    expect(errors[0]).toBe(
      `Lost contact with the sync job after ${POLL_FAILURE_LIMIT} failed status checks — it may still be running; check the server terminal`
    );
    expect(doneCount).toBe(0);
    expect(signals).toHaveLength(POLL_FAILURE_LIMIT);
    expect(signals.every((s) => s.aborted)).toBe(true); // the hung request itself is cut off
  });

  it('a start request that never settles fails the start instead of hanging the screen', async () => {
    const fetcher = vi.fn((): Promise<Response> => neverSettles());
    const errors: string[] = [];

    createRealSyncRunner({
      fetcher,
      schedule: immediately,
      pollMs: 0,
      startTimeoutMs: 15,
    }).start([item()], {
      onProgress: () => {},
      onDone: () => {},
      onError: (m) => errors.push(m),
    });

    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 2000 });
    expect(errors[0]).toBe('Sync could not start: the server did not respond');
  });

  it('a cancel request that never settles is aborted, not left dangling, and has failed', async () => {
    const cancelSignals: AbortSignal[] = [];
    const fetcher = vi.fn((u: string, init?: RequestInit): Promise<Response> => {
      if (u === '/api/sync' && init?.method === 'POST') {
        return Promise.resolve(jsonRes({ jobId: 'j1' }));
      }
      if (u.startsWith('/api/sync/cancel')) {
        if (init?.signal) cancelSignals.push(init.signal);
        return neverSettles();
      }
      return Promise.resolve(jsonRes(job({ status: 'running' })));
    });
    const cancel = createRealSyncRunner({
      fetcher,
      schedule: () => () => {},
      pollMs: 0,
      cancelTimeoutMs: 15,
    }).start([item()], NOOP_HANDLERS);
    await flush();

    const outcome = cancel();

    await vi.waitFor(() => expect(cancelSignals[0]?.aborted).toBe(true), { timeout: 2000 });
    await expect(outcome).resolves.toBe('failed');
  });
});
