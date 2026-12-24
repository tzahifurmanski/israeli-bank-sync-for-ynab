import { initJobState, applyEvent } from './job-state.js';
import { jobErrorEvent, type SyncEvent } from './sync-events.js';

const ACCTS = [
  { accountId: 'a1', name: 'Max - 7101', provider: 'max' },
  { accountId: 'a2', name: 'VISA - 7103', provider: 'visaCal' },
];

const ev = (over: Partial<SyncEvent> & Pick<SyncEvent, 'type' | 'accountId'>): SyncEvent => ({
  v: 1,
  ...over,
});

describe('initJobState', () => {
  it('starts every account queued, running, with zero fetched', () => {
    const s = initJobState('job-1', ACCTS);
    expect(s.jobId).toBe('job-1');
    expect(s.status).toBe('running');
    expect(s.accounts).toEqual([
      { accountId: 'a1', name: 'Max - 7101', provider: 'max', phase: 'queued', fetched: 0 },
      { accountId: 'a2', name: 'VISA - 7103', provider: 'visaCal', phase: 'queued', fetched: 0 },
    ]);
  });
});

describe('initJobState — an account the config does not contain (DECISIONS #122)', () => {
  it('carries no name or provider for it: nothing is invented', () => {
    const s = initJobState('j', [ACCTS[0]!, { accountId: 'gone' }]);

    expect(s.accounts[1]).toEqual({ accountId: 'gone', phase: 'queued', fetched: 0 });
    expect(s.accounts[1]).not.toHaveProperty('name');
    expect(s.accounts[1]).not.toHaveProperty('provider');
  });
});

describe('applyEvent', () => {
  it('is immutable — returns a new state, does not mutate the input', () => {
    const s0 = initJobState('j', ACCTS);
    const s1 = applyEvent(s0, ev({ type: 'phase', accountId: 'a1', phase: 'fetch' }));
    expect(s1).not.toBe(s0);
    expect(s0.accounts[0]!.phase).toBe('queued'); // original untouched
    expect(s1.accounts[0]!.phase).toBe('fetch');
  });

  it('advances phase and ticks fetched on counts events', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'phase', accountId: 'a1', phase: 'fetch' }));
    s = applyEvent(s, ev({ type: 'counts', accountId: 'a1', fetched: 12 }));
    expect(s.accounts[0]!.phase).toBe('fetch');
    expect(s.accounts[0]!.fetched).toBe(12);
    expect(s.accounts[0]!.matched).toBeUndefined(); // not provided → not set
  });

  it('merges match counts without clobbering fetched', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'counts', accountId: 'a1', fetched: 12 }));
    s = applyEvent(
      s,
      ev({ type: 'counts', accountId: 'a1', fetched: 12, matched: 8, neu: 3, pending: 1 })
    );
    expect(s.accounts[0]).toMatchObject({ fetched: 12, matched: 8, neu: 3, pending: 1 });
  });

  it('records a session id', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(
      s,
      ev({ type: 'session', accountId: 'a1', sessionId: '2026-05-31T10-00_max_7101' })
    );
    expect(s.accounts[0]!.sessionId).toBe('2026-05-31T10-00_max_7101');
  });

  it('marks an account errored (phase=error + error) without failing the job', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(
      s,
      ev({ type: 'account-error', accountId: 'a1', errorType: 'blocked', message: 'HTTP 429' })
    );
    expect(s.accounts[0]!.phase).toBe('error');
    expect(s.accounts[0]!.error).toEqual({ type: 'blocked', message: 'HTTP 429' });
    expect(s.status).toBe('running'); // a2 still queued → job not done
  });

  it('completes an account on account-done, merging counts + sessionId', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(
      s,
      ev({
        type: 'account-done',
        accountId: 'a1',
        fetched: 5,
        matched: 2,
        neu: 3,
        pending: 0,
        sessionId: 'sid',
      })
    );
    expect(s.accounts[0]).toMatchObject({
      phase: 'done',
      fetched: 5,
      matched: 2,
      neu: 3,
      pending: 0,
      sessionId: 'sid',
    });
    expect(s.status).toBe('running'); // a2 not terminal yet
  });

  it('records an account’s duration from its account-done or account-error event', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'account-done', accountId: 'a1', durationMs: 65_000 }));
    s = applyEvent(
      s,
      ev({
        type: 'account-error',
        accountId: 'a2',
        errorType: 'auth',
        message: 'x',
        durationMs: 900,
      })
    );
    expect(s.accounts.map((a) => a.durationMs)).toEqual([65_000, 900]);
  });

  it('leaves the duration unset when the event carries none', () => {
    const s = applyEvent(initJobState('j', ACCTS), ev({ type: 'account-done', accountId: 'a1' }));
    expect(s.accounts[0]).not.toHaveProperty('durationMs');
  });

  it('marks an account waiting for its bank’s pause, with how long, until its first step', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 }));
    expect(s.accounts[1]).toMatchObject({ phase: 'waiting', waitMs: 45_000 });
    expect(s.status).toBe('running');

    s = applyEvent(s, ev({ type: 'phase', accountId: 'a2', phase: 'connect' }));
    expect(s.accounts[1]!.phase).toBe('connect');
  });

  it('stamps when the pause ends from the time the server received the event', () => {
    const s = applyEvent(
      initJobState('j', ACCTS),
      ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 }),
      { receivedAt: 1_000_000 }
    );
    expect(s.accounts[1]).toMatchObject({ phase: 'waiting', waitUntil: 1_045_000 });
  });

  it('stamps no end without a receive time: the reducer never reads a clock', () => {
    const s = applyEvent(
      initJobState('j', ACCTS),
      ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 })
    );
    expect(s.accounts[1]).not.toHaveProperty('waitUntil');
  });

  it('stamps no end for a pause of unknown length', () => {
    const s = applyEvent(initJobState('j', ACCTS), ev({ type: 'waiting', accountId: 'a2' }), {
      receivedAt: 1_000_000,
    });
    expect(s.accounts[1]).not.toHaveProperty('waitUntil');
  });

  it('a later pause of the same account replaces its end', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 }), {
      receivedAt: 1_000_000,
    });
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2', waitMs: 10_000 }), {
      receivedAt: 2_000_000,
    });
    expect(s.accounts[1]!.waitUntil).toBe(2_010_000);
  });

  it.each([
    ['negative', -5_000],
    ['infinite', Infinity],
    ['not a number', NaN],
    ['a string', '45000'],
  ])('stamps no end for a pause whose length is %s', (_label, waitMs) => {
    // A worker line is parsed JSON, cast unchecked: only a real, non-negative length is stamped.
    const s = applyEvent(
      initJobState('j', ACCTS),
      ev({ type: 'waiting', accountId: 'a2', waitMs: waitMs as number }),
      { receivedAt: 1_000_000 }
    );
    expect(s.accounts[1]).not.toHaveProperty('waitUntil');
  });

  it('a later pause of unknown length clears the earlier end instead of keeping it', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 }), {
      receivedAt: 1_000_000,
    });
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2' }), { receivedAt: 2_000_000 });
    expect(s.accounts[1]).not.toHaveProperty('waitUntil');
  });

  it('a cancel during the pause ends the waiting account like any unfinished one', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a2', waitMs: 45_000 }));
    s = applyEvent(s, ev({ type: 'cancelled', accountId: 'a2' }));
    expect(s.accounts[1]!.phase).toBe('error');
  });

  it('derives job status=done once every account is terminal (done or error)', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(
      s,
      ev({
        type: 'account-done',
        accountId: 'a1',
        fetched: 1,
        matched: 0,
        neu: 1,
        pending: 0,
        sessionId: 'sid',
      })
    );
    s = applyEvent(
      s,
      ev({ type: 'account-error', accountId: 'a2', errorType: 'auth', message: 'bad creds' })
    );
    expect(s.status).toBe('done'); // one done + one error = all terminal
  });

  it('honors an explicit cancelled event', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'cancelled', accountId: 'a1' }));
    expect(s.status).toBe('cancelled');
  });

  it('cancelled: every non-terminal account becomes error("Cancelled…"), finished accounts untouched, status cancelled', () => {
    // The CLI emits exactly ONE 'cancelled' event, addressed to whichever account
    // was about to run next (sync-cli-core.ts), then stops emitting entirely — so
    // every OTHER still-queued/in-flight account never gets its own terminal event.
    // The reducer must fold ALL of them, not just event.accountId's account, or
    // they spin forever in the UI.
    const accts = [...ACCTS, { accountId: 'a3', name: 'Cal - 7104', provider: 'isracard' }];
    let s = initJobState('j', accts);
    s = applyEvent(
      s,
      ev({
        type: 'account-done',
        accountId: 'a1',
        fetched: 1,
        matched: 1,
        neu: 0,
        pending: 0,
        sessionId: 'sid',
      })
    );
    s = applyEvent(s, ev({ type: 'cancelled', accountId: 'a2' }));
    expect(s.status).toBe('cancelled');
    // a1 already finished before the cancel — must stay 'done', not be clobbered.
    expect(s.accounts.find((a) => a.accountId === 'a1')?.phase).toBe('done');
    // a2 (named on the event) and a3 (not named — was still queued) both fold.
    for (const id of ['a2', 'a3']) {
      expect(s.accounts.find((a) => a.accountId === id)).toMatchObject({
        phase: 'error',
        error: { type: 'unknown', message: 'Cancelled before this account finished' },
      });
    }
  });

  it('account-error without an errorType still keeps the message, typed unknown', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'account-error', accountId: 'a1', message: 'worker died' }));
    expect(s.accounts[0]).toMatchObject({
      phase: 'error',
      error: { type: 'unknown', message: 'worker died' },
    });
  });

  it('an empty job is never spuriously "done" — pinned at the reachable invariant', () => {
    // NOTE: with initJobState('j', []), state.accounts is always []. The
    // idx===-1 early-return (event for an account we don't track, and the
    // event isn't 'all-done') fires before the vacuous accounts.every() over
    // [] is even reached — so this exact scenario cannot be forced red via
    // the public API today; the `accounts.length > 0` guard added to the
    // all-terminal derivation is defense-in-depth against that early return
    // ever being loosened, not a fix for an observable bug here. Pinning the
    // one reachable invariant instead: status starts 'running' and an event
    // addressed to no tracked account changes nothing.
    const s0 = initJobState('j', []);
    expect(s0.status).toBe('running');
    const s1 = applyEvent(s0, ev({ type: 'counts', accountId: 'x', fetched: 0 }));
    expect(s1).toEqual(s0);
    expect(s1.status).not.toBe('done');
  });

  it('ignores events for an unknown account', () => {
    const s0 = initJobState('j', ACCTS);
    const s1 = applyEvent(s0, ev({ type: 'phase', accountId: 'ghost', phase: 'fetch' }));
    expect(s1.accounts).toEqual(s0.accounts);
  });
});

describe('applyEvent — a job-level error (DECISIONS #122)', () => {
  const CONFIG = jobErrorEvent('config', 'config/accounts.json is missing. Copy …');

  it('a job with no accounts carries the error itself, and is terminal', () => {
    const s = applyEvent(initJobState('j', []), CONFIG);

    expect(s).toEqual({
      jobId: 'j',
      status: 'error',
      accounts: [],
      error: { type: 'config', message: 'config/accounts.json is missing. Copy …' },
    });
  });

  it('folds the same error into every unfinished account, and leaves a finished one alone', () => {
    let s = initJobState('j', ACCTS);
    s = applyEvent(s, ev({ type: 'account-done', accountId: 'a1', fetched: 3 }));
    s = applyEvent(s, CONFIG);

    expect(s.status).toBe('error');
    expect(s.accounts[0]).toMatchObject({ phase: 'done', fetched: 3 });
    expect(s.accounts[0]).not.toHaveProperty('error');
    expect(s.accounts[1]).toMatchObject({
      phase: 'error',
      error: { type: 'config', message: 'config/accounts.json is missing. Copy …' },
    });
  });

  it('is idempotent: a second job error changes nothing, the first one stays', () => {
    const once = applyEvent(initJobState('j', ACCTS), CONFIG);
    const twice = applyEvent(once, jobErrorEvent('auth', 'credentials not loaded'));

    expect(twice).toBe(once);
    expect(applyEvent(once, CONFIG)).toBe(once);
  });

  it('keeps its status against a later line: all-done, a late account-done, a cancel', () => {
    let s = applyEvent(initJobState('j', ACCTS), CONFIG);
    s = applyEvent(s, ev({ type: 'all-done', accountId: '' }));
    expect(s.status).toBe('error');
    s = applyEvent(s, ev({ type: 'account-done', accountId: 'a1' }));
    expect(s.status).toBe('error');
    expect(applyEvent(s, ev({ type: 'cancelled', accountId: '' }))).toBe(s);
  });

  it('a cancelled job keeps its verdict: a job error after the cancel changes nothing', () => {
    const cancelled = applyEvent(
      initJobState('j', ACCTS),
      ev({ type: 'cancelled', accountId: '' })
    );

    expect(applyEvent(cancelled, CONFIG)).toBe(cancelled);
  });

  it('a job error with no type or message is still an error, typed unknown', () => {
    const s = applyEvent(initJobState('j', []), ev({ type: 'job-error', accountId: '' }));

    expect(s.error).toEqual({ type: 'unknown', message: '' });
  });

  it('marks signInWaiting on sign-in-waiting and clears it on match or terminal events', () => {
    let s = applyEvent(initJobState('j', ACCTS), ev({ type: 'sign-in-waiting', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBe(true);

    s = applyEvent(s, ev({ type: 'phase', accountId: 'a1', phase: 'match' }));
    expect(s.accounts[0]?.signInWaiting).toBeUndefined();

    s = applyEvent(s, ev({ type: 'sign-in-waiting', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBe(true);
    s = applyEvent(s, ev({ type: 'account-done', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBeUndefined();
  });

  it('clears signInWaiting when a sign-in settles or pauses between windows', () => {
    let s = applyEvent(initJobState('j', ACCTS), ev({ type: 'sign-in-waiting', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBe(true);

    s = applyEvent(s, ev({ type: 'sign-in-waiting', accountId: 'a1', signInWaiting: false }));
    expect(s.accounts[0]?.signInWaiting).toBeUndefined();

    s = applyEvent(s, ev({ type: 'sign-in-waiting', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBe(true);

    s = applyEvent(s, ev({ type: 'waiting', accountId: 'a1', waitMs: 5000 }));
    expect(s.accounts[0]?.signInWaiting).toBeUndefined();

    s = applyEvent(s, ev({ type: 'sign-in-waiting', accountId: 'a1' }));
    expect(s.accounts[0]?.signInWaiting).toBe(true);

    s = applyEvent(s, ev({ type: 'phase', accountId: 'a1', phase: 'connect' }));
    expect(s.accounts[0]?.signInWaiting).toBeUndefined();
  });

  it('never mutates its input', () => {
    const s0 = initJobState('j', ACCTS);
    const snapshot = JSON.stringify(s0);
    applyEvent(s0, CONFIG);
    expect(JSON.stringify(s0)).toBe(snapshot);
  });
});
