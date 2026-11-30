import {
  createTimingRecorder,
  NO_TIMING,
  timed,
  createProgressMarks,
  scraperPhaseSpans,
  buildTimingReport,
  summarizeSpans,
  medianSummary,
  compareSummaries,
  formatSummary,
  formatComparison,
  formatSeconds,
  formatElapsed,
  runFileName,
  isRunFileName,
  runFilesOldestFirst,
  summarizeReport,
  reportFileName,
  runFilesToPrune,
  lastLoginOutcomes,
  type TimingSpan,
  type TimingSummary,
} from './sync-timings.js';

/** A hand-cranked clock: `tick(ms)` moves it forward. */
function manualClock(startMs = 1_000_000): { now: () => number; tick: (ms: number) => void } {
  let t = startMs;
  return { now: () => t, tick: (ms) => (t += ms) };
}

describe('createTimingRecorder', () => {
  it('records nested spans with their parent, start, end and attributes', () => {
    const clock = manualClock(0);
    const timer = createTimingRecorder(clock.now);
    const job = timer.start('job');
    clock.tick(100);
    const account = job.child('account', { provider: 'isracard', accountName: 'Card A' });
    clock.tick(250);
    account.end({ outcome: 'ok' });
    clock.tick(50);
    job.end();

    expect(timer.spans()).toEqual([
      { id: 1, name: 'job', startMs: 0, endMs: 400, attrs: {} },
      {
        id: 2,
        parentId: 1,
        name: 'account',
        startMs: 100,
        endMs: 350,
        attrs: { provider: 'isracard', accountName: 'Card A', outcome: 'ok' },
      },
    ]);
  });

  it('keeps the first end of a span; a second end changes nothing', () => {
    const clock = manualClock(0);
    const timer = createTimingRecorder(clock.now);
    const span = timer.start('job');
    clock.tick(10);
    span.end({ outcome: 'ok' });
    clock.tick(10);
    span.end({ outcome: 'error' });
    expect(timer.spans()[0]).toMatchObject({ endMs: 10, attrs: { outcome: 'ok' } });
  });

  it('reports elapsed time while running and the final duration once ended', () => {
    const clock = manualClock(0);
    const span = createTimingRecorder(clock.now).start('account');
    clock.tick(30);
    expect(span.elapsedMs()).toBe(30);
    span.end();
    clock.tick(30);
    expect(span.elapsedMs()).toBe(30);
  });

  it('adds an already-finished child span from known instants', () => {
    const clock = manualClock(0);
    const timer = createTimingRecorder(clock.now);
    const fetch = timer.start('fetch');
    fetch.add('login.page', 5, 20, { waitsOnUser: true });
    expect(timer.spans()[1]).toEqual({
      id: 2,
      parentId: 1,
      name: 'login.page',
      startMs: 5,
      endMs: 20,
      attrs: { waitsOnUser: true },
    });
  });

  it('hands out copies, so a caller cannot edit the recorded spans', () => {
    const timer = createTimingRecorder(() => 0);
    timer.start('job', { provider: 'max' });
    const [first] = timer.spans();
    first!.attrs.provider = 'changed';
    expect(timer.spans()[0]!.attrs.provider).toBe('max');
  });

  it('exposes its clock, on the recorder and on every span', () => {
    const timer = createTimingRecorder(() => 42);
    expect(timer.now()).toBe(42);
    expect(timer.start('job').now()).toBe(42);
  });
});

describe('NO_TIMING', () => {
  it('records nothing and reports no elapsed time', () => {
    const span = NO_TIMING.start('job');
    const child = span.child('account');
    child.add('login.page', 1, 2);
    child.end();
    span.end();
    expect(NO_TIMING.spans()).toEqual([]);
    expect(span.elapsedMs()).toBeUndefined();
    expect(child.elapsedMs()).toBeUndefined();
    expect(NO_TIMING.now()).toBe(0);
    expect(span.now()).toBe(0);
  });
});

describe('timed', () => {
  it('wraps a step in a child span marked ok, and returns its value', async () => {
    const clock = manualClock(0);
    const timer = createTimingRecorder(clock.now);
    const job = timer.start('job');
    const value = await timed(job, 'setup.rules', () => {
      clock.tick(7);
      return Promise.resolve('rules');
    });
    expect(value).toBe('rules');
    expect(timer.spans()[1]).toMatchObject({
      name: 'setup.rules',
      parentId: 1,
      startMs: 0,
      endMs: 7,
      attrs: { outcome: 'ok' },
    });
  });

  it('marks the span as an error and rethrows when the step rejects', async () => {
    const timer = createTimingRecorder(() => 0);
    const job = timer.start('job');
    await expect(
      timed(job, 'setup.ynab.history', () => Promise.reject(new Error('boom')))
    ).rejects.toThrow('boom');
    expect(timer.spans()[1]).toMatchObject({
      name: 'setup.ynab.history',
      attrs: { outcome: 'error' },
    });
  });
});

describe('createProgressMarks', () => {
  it('keeps the FIRST instant of each progress type', () => {
    const clock = manualClock(0);
    const marks = createProgressMarks(clock.now);
    clock.tick(5);
    marks.onProgress('INITIALIZING');
    clock.tick(5);
    marks.onProgress('INITIALIZING');
    clock.tick(5);
    marks.onProgress('LOGGING_IN');
    expect(marks.marks()).toEqual({ INITIALIZING: 5, LOGGING_IN: 15 });
  });
});

describe('scraperPhaseSpans', () => {
  // The library's real order: START_SCRAPING, INITIALIZING ×2, LOGGING_IN, LOGIN_SUCCESS,
  // TERMINATING, END_SCRAPING.
  const full = {
    START_SCRAPING: 0,
    INITIALIZING: 1,
    LOGGING_IN: 10,
    LOGIN_SUCCESS: 30,
    TERMINATING: 70,
    END_SCRAPING: 75,
  };

  it('splits a browser login into page, sign-in, download and close', () => {
    expect(scraperPhaseSpans(0, 80, full, false)).toEqual([
      { name: 'login.page', startMs: 0, endMs: 10 },
      { name: 'login.signin', startMs: 10, endMs: 30 },
      { name: 'login.download', startMs: 30, endMs: 70 },
      { name: 'login.close', startMs: 70, endMs: 80 },
    ]);
  });

  it('marks the page and sign-in steps as waiting on the user for an interactive bank', () => {
    const spans = scraperPhaseSpans(0, 80, full, true);
    expect(spans.filter((s) => s.waitsOnUser).map((s) => s.name)).toEqual([
      'login.page',
      'login.signin',
    ]);
  });

  it('ends the sign-in at the return when the login never succeeded', () => {
    expect(scraperPhaseSpans(0, 40, { LOGGING_IN: 10 }, false)).toEqual([
      { name: 'login.page', startMs: 0, endMs: 10 },
      { name: 'login.signin', startMs: 10, endMs: 40 },
    ]);
  });

  it('ends the download at the return when no TERMINATING arrived', () => {
    expect(scraperPhaseSpans(0, 50, { LOGGING_IN: 10, LOGIN_SUCCESS: 20 }, false)).toEqual([
      { name: 'login.page', startMs: 0, endMs: 10 },
      { name: 'login.signin', startMs: 10, endMs: 20 },
      { name: 'login.download', startMs: 20, endMs: 50 },
    ]);
  });

  it('returns no phases for a scraper that never logs in through a page (OneZero)', () => {
    expect(scraperPhaseSpans(0, 50, { START_SCRAPING: 0, TERMINATING: 40 }, false)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

let nextId = 1;
function span(over: Partial<TimingSpan> & Pick<TimingSpan, 'name' | 'startMs'>): TimingSpan {
  return { id: nextId++, attrs: {}, ...over };
}

/** One job: setup, two Isracard cards on one login (two logins today), and a pause between them. */
function sampleSpans(): TimingSpan[] {
  nextId = 1;
  const job = span({ name: 'job', startMs: 1000, endMs: 101_000 });
  const setup = span({ name: 'setup', parentId: job.id, startMs: 1000, endMs: 6000 });
  const rules = span({ name: 'setup.rules', parentId: setup.id, startMs: 1000, endMs: 1500 });
  const history = span({
    name: 'setup.ynab.history',
    parentId: setup.id,
    startMs: 1500,
    endMs: 6000,
  });
  const accountAttrs = { provider: 'isracard', login: 'Isracard-Sam' };
  const a1 = span({
    name: 'account',
    parentId: job.id,
    startMs: 6000,
    endMs: 31_000,
    attrs: { ...accountAttrs, accountName: 'Card A', outcome: 'ok' },
  });
  const f1 = span({
    name: 'fetch',
    parentId: a1.id,
    startMs: 6000,
    endMs: 26_000,
    attrs: { ...accountAttrs, rows: 12 },
  });
  const p1 = span({
    name: 'login.page',
    parentId: f1.id,
    startMs: 6000,
    endMs: 14_000,
    attrs: { waitsOnUser: true },
  });
  const h1 = span({ name: 'ynab.history', parentId: a1.id, startMs: 26_000, endMs: 28_000 });
  const m1 = span({ name: 'match', parentId: a1.id, startMs: 28_000, endMs: 29_000 });
  const w1 = span({ name: 'write', parentId: a1.id, startMs: 29_000, endMs: 31_000 });
  const pause = span({
    name: 'pause',
    parentId: job.id,
    startMs: 31_000,
    endMs: 76_000,
    attrs: { provider: 'isracard' },
  });
  const a2 = span({
    name: 'account',
    parentId: job.id,
    startMs: 76_000,
    endMs: 101_000,
    attrs: { ...accountAttrs, accountName: 'Card B', outcome: 'ok' },
  });
  const f2 = span({
    name: 'fetch',
    parentId: a2.id,
    startMs: 76_000,
    endMs: 96_000,
    attrs: { ...accountAttrs, rows: 3 },
  });
  const p2 = span({
    name: 'login.page',
    parentId: f2.id,
    startMs: 76_000,
    endMs: 82_000,
    attrs: { waitsOnUser: true },
  });
  return [job, setup, rules, history, a1, f1, p1, h1, m1, w1, pause, a2, f2, p2];
}

describe('summarizeSpans', () => {
  it('counts accounts, logins and pauses', () => {
    expect(summarizeSpans(sampleSpans(), 101_000).counts).toEqual({
      accounts: 2,
      logins: 2,
      pauses: 1,
    });
  });

  it('measures the whole job, the start latency, setup and each setup step', () => {
    const { metrics } = summarizeSpans(sampleSpans(), 101_000, 400);
    expect(metrics.job).toMatchObject({ ms: 100_000 });
    expect(metrics.start).toMatchObject({ ms: 600 });
    expect(metrics.setup).toMatchObject({ ms: 5000 });
    expect(metrics['setup.rules']).toMatchObject({ ms: 500 });
    expect(metrics['setup.ynab.history']).toMatchObject({ ms: 4500 });
  });

  it('leaves out the start latency when the request time is unknown', () => {
    expect(summarizeSpans(sampleSpans(), 101_000).metrics.start).toBeUndefined();
  });

  it('sums the pauses and counts them', () => {
    expect(summarizeSpans(sampleSpans(), 101_000).metrics.pauses).toMatchObject({
      ms: 45_000,
      count: 1,
    });
  });

  it('sums every login of one credential, with its count and phase totals', () => {
    const { metrics } = summarizeSpans(sampleSpans(), 101_000);
    expect(metrics['login:isracard/Isracard-Sam']).toMatchObject({ ms: 40_000, count: 2 });
    expect(metrics['login:isracard/Isracard-Sam:login.page']).toMatchObject({
      ms: 14_000,
      count: 2,
      waitsOnUser: true,
    });
  });

  it('breaks each account into fetch, YNAB history, matching and writing', () => {
    const { metrics } = summarizeSpans(sampleSpans(), 101_000);
    expect(metrics['account:Card A']).toMatchObject({ ms: 25_000 });
    expect(metrics['account:Card A:fetch']).toMatchObject({ ms: 20_000 });
    expect(metrics['account:Card A:ynab.history']).toMatchObject({ ms: 2000 });
    expect(metrics['account:Card A:match']).toMatchObject({ ms: 1000 });
    expect(metrics['account:Card A:write']).toMatchObject({ ms: 2000 });
  });

  it('orders the metrics: job, start, setup, pauses, logins, then accounts', () => {
    const keys = Object.keys(summarizeSpans(sampleSpans(), 101_000, 400).metrics);
    expect(keys.slice(0, 6)).toEqual([
      'job',
      'start',
      'setup',
      'setup.rules',
      'setup.ynab.history',
      'pauses',
    ]);
    expect(keys.indexOf('login:isracard/Isracard-Sam')).toBeLessThan(
      keys.indexOf('account:Card A')
    );
  });

  it('ends a span that never ended (a cancelled run) at the report time', () => {
    nextId = 1;
    const job = span({ name: 'job', startMs: 0 });
    expect(summarizeSpans([job], 9000).metrics.job).toMatchObject({ ms: 9000 });
  });

  it('names an account by its id when it has no name', () => {
    nextId = 1;
    const job = span({ name: 'job', startMs: 0, endMs: 10 });
    const acct = span({
      name: 'account',
      parentId: job.id,
      startMs: 0,
      endMs: 10,
      attrs: { accountId: 'a1' },
    });
    expect(summarizeSpans([job, acct], 10).metrics['account:a1']).toMatchObject({ ms: 10 });
  });

  it('keys a login by its provider when the item name is unknown', () => {
    nextId = 1;
    const job = span({ name: 'job', startMs: 0, endMs: 10 });
    const fetch = span({
      name: 'fetch',
      parentId: job.id,
      startMs: 0,
      endMs: 10,
      attrs: { provider: 'max' },
    });
    expect(summarizeSpans([job, fetch], 10).metrics['login:max/max']).toMatchObject({ ms: 10 });
  });
});

describe('summarizeSpans fallbacks', () => {
  it('labels a step it has no wording for by its span name, and an unnamed bank as unknown', () => {
    nextId = 1;
    const job = span({ name: 'job', startMs: 0, endMs: 10 });
    const setup = span({ name: 'setup', parentId: job.id, startMs: 0, endMs: 5 });
    const odd = span({ name: 'setup.other', parentId: setup.id, startMs: 0, endMs: 5 });
    const acct = span({ name: 'account', parentId: job.id, startMs: 5, endMs: 10 });
    const step = span({ name: 'other.step', parentId: acct.id, startMs: 5, endMs: 6 });
    const fetch = span({ name: 'fetch', parentId: acct.id, startMs: 6, endMs: 10 });
    const phase = span({ name: 'login.other', parentId: fetch.id, startMs: 6, endMs: 7 });
    const { metrics } = summarizeSpans([job, setup, odd, acct, step, fetch, phase], 10);
    expect(metrics['setup.other']).toMatchObject({ label: 'setup.other' });
    expect(metrics['account:unknown']).toMatchObject({ label: 'Account unknown' });
    expect(metrics['account:unknown:other.step']).toMatchObject({ label: 'other.step' });
    expect(metrics['login:unknown/unknown']).toMatchObject({ ms: 4 });
    expect(metrics['login:unknown/unknown:login.other']).toMatchObject({ label: 'login.other' });
  });
});

describe('summarizeSpans on a hand-made report', () => {
  it('keys a step named __proto__ as a plain step, never touching Object.prototype', () => {
    nextId = 1;
    const job = span({ name: 'job', startMs: 0, endMs: 10 });
    const setup = span({ name: 'setup', parentId: job.id, startMs: 0, endMs: 5 });
    const odd = span({ name: '__proto__', parentId: setup.id, startMs: 0, endMs: 5 });
    const { metrics } = summarizeSpans([job, setup, odd], 10);
    expect(Object.keys(metrics)).toContain('__proto__');
    expect(({} as Record<string, unknown>).ms).toBeUndefined();
    const median = medianSummary([summarizeSpans([job, setup, odd], 10)]);
    expect(Object.keys(median.metrics)).toContain('__proto__');
    expect(({} as Record<string, unknown>).count).toBeUndefined();
  });
});

describe('buildTimingReport', () => {
  it('carries the job identity, the window start and the raw spans', () => {
    const spans = sampleSpans();
    const report = buildTimingReport({
      jobId: 'job-1',
      requestedAt: 400,
      lookbackStart: '2026-10-15',
      spans,
      finishedAt: 101_000,
    });
    expect(report).toMatchObject({
      v: 1,
      jobId: 'job-1',
      requestedAt: 400,
      startedAt: 1000,
      finishedAt: 101_000,
      lookbackStart: '2026-10-15',
      spans,
    });
    expect(report).not.toHaveProperty('summary'); // summarized when read, by today's code
  });

  it('is summarized from its spans, named after its run file', () => {
    const report = buildTimingReport({
      jobId: 'job-1',
      requestedAt: 400,
      spans: sampleSpans(),
      finishedAt: 101_000,
    });
    expect(reportFileName(report)).toBe(runFileName(1000, 'job-1'));
    const summary = summarizeReport(report);
    expect(summary.metrics.start).toMatchObject({ ms: 600 });
    expect(summary.runs).toEqual([runFileName(1000, 'job-1')]);
  });

  it('fills unknowns with null and starts at the report time when there is no job span', () => {
    const report = buildTimingReport({ spans: [], finishedAt: 5000 });
    expect(report).toMatchObject({
      jobId: null,
      requestedAt: null,
      startedAt: 5000,
      lookbackStart: null,
    });
    expect(summarizeReport(report).counts).toEqual({ accounts: 0, logins: 0, pauses: 0 });
    expect(reportFileName(report)).toBe(runFileName(5000));
  });
});

// ---------------------------------------------------------------------------
// Baseline and comparison
// ---------------------------------------------------------------------------

function summaryOf(runs: string[], metrics: TimingSummary['metrics'], logins = 9): TimingSummary {
  return { v: 1, runs, counts: { accounts: 9, logins, pauses: 5 }, metrics };
}

describe('medianSummary', () => {
  it('takes the median of each step across runs, and of each count', () => {
    const median = medianSummary([
      summaryOf(['r1'], { job: { label: 'Whole sync', ms: 300, count: 1 } }, 9),
      summaryOf(['r2'], { job: { label: 'Whole sync', ms: 100, count: 1 } }, 6),
      summaryOf(['r3'], { job: { label: 'Whole sync', ms: 200, count: 1 } }, 9),
    ]);
    expect(median.metrics.job).toEqual({ label: 'Whole sync', ms: 200, count: 1 });
    expect(median.counts.logins).toBe(9);
    expect(median.runs).toEqual(['r1', 'r2', 'r3']);
  });

  it('averages the two middle values for an even number of runs', () => {
    const median = medianSummary([
      summaryOf(['r1'], { job: { label: 'Whole sync', ms: 100, count: 1 } }),
      summaryOf(['r2'], { job: { label: 'Whole sync', ms: 200, count: 3 } }),
    ]);
    expect(median.metrics.job).toEqual({ label: 'Whole sync', ms: 150, count: 2 });
  });

  it('takes a step that only some runs have from those runs, and keeps its user-wait flag', () => {
    const median = medianSummary([
      summaryOf(['r1'], { job: { label: 'Whole sync', ms: 100, count: 1 } }),
      summaryOf(['r2'], {
        job: { label: 'Whole sync', ms: 100, count: 1 },
        'login:x/y:login.page': { label: 'page', ms: 40, count: 1, waitsOnUser: true },
      }),
    ]);
    expect(median.metrics['login:x/y:login.page']).toEqual({
      label: 'page',
      ms: 40,
      count: 1,
      waitsOnUser: true,
    });
  });

  it('lists a step only later runs have where those runs have it, not under the last account', () => {
    const step = (ms: number): TimingSummary['metrics'][string] => ({ label: 's', ms, count: 1 });
    const median = medianSummary([
      summaryOf(['old'], {
        job: step(9),
        setup: step(3),
        'setup.rules': step(1),
        'account:A': step(5),
      }),
      summaryOf(['new'], {
        job: step(9),
        setup: step(3),
        'setup.rules': step(1),
        'setup.loginHistory': step(1),
        'account:A': step(5),
      }),
    ]);
    expect(Object.keys(median.metrics)).toEqual([
      'job',
      'setup',
      'setup.rules',
      'setup.loginHistory',
      'account:A',
    ]);
  });

  it('lists a step only a later run has first when it comes first in that run', () => {
    const step = { label: 's', ms: 1, count: 1 };
    const median = medianSummary([
      summaryOf(['old'], { setup: step, pauses: step }),
      summaryOf(['new'], { job: step, setup: step, pauses: step }),
    ]);
    expect(Object.keys(median.metrics)).toEqual(['job', 'setup', 'pauses']);
  });

  it('keeps the first run’s order for steps the runs order differently, and loses none', () => {
    const step = { label: 's', ms: 1, count: 1 };
    const median = medianSummary([
      summaryOf(['r1'], { 'account:A': step, 'account:B': step }),
      summaryOf(['r2'], { 'account:B': step, 'account:A': step, 'account:C': step }),
    ]);
    expect(Object.keys(median.metrics)).toEqual(['account:A', 'account:B', 'account:C']);
  });

  it('refuses an empty list', () => {
    expect(() => medianSummary([])).toThrow('at least one');
  });
});

describe('compareSummaries', () => {
  const baseline = summaryOf(['base'], {
    job: { label: 'Whole sync', ms: 400_000, count: 1 },
    pauses: { label: 'Pauses', ms: 225_000, count: 5 },
    'account:Old': { label: 'Old', ms: 10_000, count: 1 },
  });
  const run = summaryOf(
    ['run'],
    {
      job: { label: 'Whole sync', ms: 200_000, count: 1 },
      pauses: { label: 'Pauses', ms: 90_000, count: 2 },
      'account:New': { label: 'New', ms: 5000, count: 1 },
    },
    6
  );

  it('pairs each step with its change in ms and percent', () => {
    const { rows } = compareSummaries(baseline, run);
    expect(rows[0]).toEqual({
      key: 'job',
      label: 'Whole sync',
      baseMs: 400_000,
      runMs: 200_000,
      deltaMs: -200_000,
      pct: -50,
      waitsOnUser: false,
    });
  });

  it('keeps a step present on only one side, with no change figures', () => {
    const { rows } = compareSummaries(baseline, run);
    expect(rows.find((r) => r.key === 'account:New')).toMatchObject({
      baseMs: null,
      runMs: 5000,
      deltaMs: null,
      pct: null,
    });
    expect(rows.find((r) => r.key === 'account:Old')).toMatchObject({
      baseMs: 10_000,
      runMs: null,
      deltaMs: null,
      pct: null,
    });
  });

  it('lists a step only the run has where the run has it (the shared step order)', () => {
    const step = { label: 's', ms: 1, count: 1 };
    const { rows } = compareSummaries(
      summaryOf(['base'], { setup: step, pauses: step }),
      summaryOf(['run'], { setup: step, 'setup.loginHistory': step, pauses: step })
    );
    expect(rows.map((r) => r.key)).toEqual(['setup', 'setup.loginHistory', 'pauses']);
  });

  it('compares the counts', () => {
    expect(compareSummaries(baseline, run).counts).toEqual([
      { name: 'accounts', base: 9, run: 9 },
      { name: 'logins', base: 9, run: 6 },
      { name: 'pauses', base: 5, run: 5 },
    ]);
  });

  it('gives no percent when the baseline step took no time', () => {
    const zero = summaryOf(['b'], { job: { label: 'Whole sync', ms: 0, count: 1 } });
    expect(compareSummaries(zero, run).rows[0]).toMatchObject({ deltaMs: 200_000, pct: null });
  });
});

describe('formatting', () => {
  it('formats a step duration in seconds, with minutes once past one', () => {
    expect(formatSeconds(400)).toBe('0.4s');
    expect(formatSeconds(12_345)).toBe('12.3s');
    expect(formatSeconds(65_200)).toBe('1m 05.2s');
    expect(formatSeconds(-65_200)).toBe('-1m 05.2s');
  });

  it('formats an elapsed time for the sync screen', () => {
    expect(formatElapsed(900)).toBe('1s');
    expect(formatElapsed(41_000)).toBe('41s');
    expect(formatElapsed(161_000)).toBe('2m 41s');
    expect(formatElapsed(3_725_000)).toBe('1h 02m');
  });

  it('prints a summary table with the counts, a user-wait marker and its footnote', () => {
    const text = formatSummary(summarizeSpans(sampleSpans(), 101_000));
    expect(text).toContain('2 accounts · 2 logins · 1 pause');
    expect(text).toMatch(/Whole sync\s+1m 40\.0s/);
    expect(text).toMatch(/\* .*waiting for you/);
    expect(text).toMatch(/login page\*?\s+14\.0s ×2/);
  });

  it('prints a summary without the footnote when no step waits on the user', () => {
    expect(
      formatSummary(summaryOf(['r'], { job: { label: 'Whole sync', ms: 1000, count: 1 } }))
    ).not.toContain('waiting for you');
  });

  it('prints a slower step with a plus sign, and no percent over a zero baseline', () => {
    const baseline = summaryOf(['b'], {
      job: { label: 'Whole sync', ms: 100_000, count: 1 },
      start: { label: 'Start', ms: 0, count: 1 },
      'login:x/y:login.page': { label: 'login page', ms: 1000, count: 1, waitsOnUser: true },
    });
    const run = summaryOf(['r'], {
      job: { label: 'Whole sync', ms: 112_000, count: 1 },
      start: { label: 'Start', ms: 500, count: 1 },
      'login:x/y:login.page': { label: 'login page', ms: 1000, count: 1 },
    });
    const text = formatComparison(compareSummaries(baseline, run));
    expect(text).toMatch(/Whole sync\s+1m 40\.0s\s+1m 52\.0s\s+\+12\.0s \(\+12%\)/);
    expect(text).toMatch(/Start\s+0\.0s\s+0\.5s\s+\+0\.5s$/m);
    expect(text).toMatch(/ {2}login page\*/);
    expect(text).toMatch(/\* .*waiting for you/);
  });

  it('prints a comparison with each change, and a dash where a side is missing', () => {
    const baseline = summaryOf(['base'], {
      job: { label: 'Whole sync', ms: 400_000, count: 1 },
      'account:Old': { label: 'Old', ms: 1000, count: 1 },
    });
    const run = summaryOf(['run'], { job: { label: 'Whole sync', ms: 200_000, count: 1 } }, 6);
    const text = formatComparison(compareSummaries(baseline, run));
    expect(text).toMatch(/Whole sync\s+6m 40\.0s\s+3m 20\.0s\s+-3m 20\.0s \(-50%\)/);
    expect(text).toMatch(/Old\s+1\.0s\s+—\s+—/);
    expect(text).toContain('logins: 9 → 6');
  });
});

// ---------------------------------------------------------------------------
// Run files
// ---------------------------------------------------------------------------

describe('run files', () => {
  const t = Date.parse('2026-11-14T14:22:45.929Z');

  it('names a run file by its UTC start second and the first 8 characters of the job id', () => {
    expect(runFileName(t, 'ab12cd34-0000-4000-8000-000000000001')).toBe(
      '2026-11-14T14-22-45_ab12cd34.json'
    );
    expect(runFileName(t)).toBe('2026-11-14T14-22-45_local.json');
  });

  it('keeps only letters and digits of the job id, so a crafted id cannot leave the folder', () => {
    expect(runFileName(t, '../../x')).toBe('2026-11-14T14-22-45_x.json');
    expect(runFileName(t, '/..//..')).toBe('2026-11-14T14-22-45_local.json');
    expect(isRunFileName(runFileName(t, 'a/b\\c:d'))).toBe(true);
  });

  it('recognises only run files, never the baseline or a stray file', () => {
    expect(isRunFileName('2026-11-14T14-22-45_ab12cd34.json')).toBe(true);
    expect(isRunFileName('baseline.json')).toBe(false);
    expect(isRunFileName('2026-11-14T14-22-45_ab12cd34.json.tmp')).toBe(false);
    expect(isRunFileName('notes.txt')).toBe(false);
  });

  it('lists only the run files, oldest first', () => {
    expect(
      runFilesOldestFirst([
        'baseline.json',
        '2026-11-14T14-22-45_aaaa.json',
        '2026-11-15T09-00-00_bbbb.json',
        '2026-11-13T23-59-59_cccc.json',
      ])
    ).toEqual([
      '2026-11-13T23-59-59_cccc.json',
      '2026-11-14T14-22-45_aaaa.json',
      '2026-11-15T09-00-00_bbbb.json',
    ]);
    expect(runFilesOldestFirst(['baseline.json'])).toEqual([]);
  });

  it('prunes the oldest run files beyond the limit, never the baseline', () => {
    const names = [
      'baseline.json',
      '2026-11-12T00-00-00_a.json',
      '2026-11-13T00-00-00_b.json',
      '2026-11-14T00-00-00_c.json',
    ];
    expect(runFilesToPrune(names, 2)).toEqual(['2026-11-12T00-00-00_a.json']);
    expect(runFilesToPrune(names, 5)).toEqual([]);
  });
});

// DECISIONS #96: the retry guard reads each login's most recent recorded attempt.
describe('lastLoginOutcomes', () => {
  const fetchSpan = (login: string, startMs: number, outcome?: 'ok' | 'error'): TimingSpan =>
    span({
      name: 'fetch',
      startMs,
      ...(outcome !== undefined ? { endMs: startMs + 1000 } : {}),
      attrs: { provider: 'visaCal', login, ...(outcome !== undefined ? { outcome } : {}) },
    });

  it('keeps the newest outcome per login, across reports given oldest first', () => {
    const older = { spans: [fetchSpan('Visa-A', 10, 'ok'), fetchSpan('Visa-B', 20, 'ok')] };
    const newer = { spans: [fetchSpan('Visa-B', 30, 'error')] };
    expect(lastLoginOutcomes([older, newer])).toEqual(
      new Map([
        ['Visa-A', 'ok'],
        ['Visa-B', 'error'],
      ])
    );
  });

  it('orders one report by start time, not by the order spans were stored in', () => {
    const report = { spans: [fetchSpan('Visa-A', 50, 'ok'), fetchSpan('Visa-A', 20, 'error')] };
    expect(lastLoginOutcomes([report]).get('Visa-A')).toBe('ok');
  });

  it('skips a fetch that never ended (a cancel) and spans that are not logins', () => {
    const report = {
      spans: [
        fetchSpan('Visa-A', 10, 'error'),
        fetchSpan('Visa-A', 20),
        span({
          name: 'account',
          startMs: 30,
          endMs: 40,
          attrs: { login: 'Visa-A', outcome: 'ok' },
        }),
        span({ name: 'fetch', startMs: 50, endMs: 60, attrs: { outcome: 'ok' } }),
      ],
    };
    expect(lastLoginOutcomes([report])).toEqual(new Map([['Visa-A', 'error']]));
  });

  it('has no entry for a login it never saw', () => {
    expect(lastLoginOutcomes([]).get('Visa-A')).toBeUndefined();
  });
});

describe('summarizeSpans: a retried rejected sign-in', () => {
  it('keeps the repeat and its pause apart from the usual steps, and labels the history load', () => {
    const job = span({ name: 'job', startMs: 0, endMs: 100_000 });
    const setup = span({ name: 'setup', parentId: job.id, startMs: 0, endMs: 100 });
    const account = span({
      name: 'account',
      parentId: job.id,
      startMs: 100,
      endMs: 90_000,
      attrs: { accountName: 'Card' },
    });
    const at = (name: string, startMs: number, endMs: number, retry: boolean): TimingSpan =>
      span({
        name,
        parentId: account.id,
        startMs,
        endMs,
        attrs: { provider: 'visaCal', ...(retry ? { reason: 'retry' as const } : {}) },
      });
    const spans = [
      job,
      setup,
      span({ name: 'setup.loginHistory', parentId: setup.id, startMs: 0, endMs: 100 }),
      account,
      at('fetch', 100, 30_000, false),
      at('pause', 30_000, 75_000, true),
      at('fetch', 75_000, 88_000, true),
    ];
    const { metrics, counts } = summarizeSpans(spans, 100_000);
    expect(metrics['setup.loginHistory']).toMatchObject({ label: 'login history (retry guard)' });
    expect(metrics['account:Card:pause.retry']).toMatchObject({
      label: 'pause before signing in again',
      ms: 45_000,
    });
    expect(metrics['account:Card:fetch.retry']).toMatchObject({
      label: 'bank fetch, signed in again',
      ms: 13_000,
    });
    expect(metrics['account:Card:fetch']).toMatchObject({ ms: 29_900, count: 1 });
    expect(metrics['account:Card:pause']).toBeUndefined();
    expect(counts).toMatchObject({ logins: 2, pauses: 1 });
  });
});
