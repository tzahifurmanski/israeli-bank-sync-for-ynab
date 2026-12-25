/**
 * Timings for the real bank sync: how long the whole job and each of its steps took, so a
 * change to the sync can be measured against a baseline taken on the code before it.
 *
 * Three layers, all pure (no fs, no clock of its own, no runtime imports — the web bundle
 * imports `formatElapsed` through `@sync/sync-timings`):
 *  - a span recorder (`createTimingRecorder`): the worker opens a span per step and closes it;
 *    `NO_TIMING` is the do-nothing recorder every caller defaults to;
 *  - a summary (`summarizeSpans`): the spans folded into keyed, labelled step durations, the
 *    unit a baseline is made of (`medianSummary`) and compared on (`compareSummaries`);
 *  - text for the server terminal and the `scripts/sync-timings.ts` command.
 *
 * What a span may carry is fixed by `SpanAttrs`: provider, credential item name, YNAB account
 * id/name, window bounds, a row count, the outcome, and whether the step can include the
 * owner's own input. Never a credential, never an amount.
 */

export type SpanOutcome = 'ok' | 'error';

export interface SpanAttrs {
  provider?: string;
  /** The 1Password item name the login used (a name, never a value). */
  login?: string;
  accountId?: string;
  accountName?: string;
  /** `YYYY-MM-DD..YYYY-MM-DD`. */
  window?: string;
  rows?: number;
  outcome?: SpanOutcome;
  /** The step can include time spent waiting for the owner (a bot check, an SMS code). */
  waitsOnUser?: boolean;
  /**
   * Why a step ran, when it is not the usual one: `retry` marks the one repeat of a sign-in the
   * bank rejected (its `fetch`) and the pause before it (DECISIONS #96). A summary keeps such a
   * step apart from the usual ones of its account.
   */
  reason?: 'retry';
  /** On a Visa Cal `fetch`: the login POST was sent (`login-check.ts`, DECISIONS #96). */
  loginSubmitted?: boolean;
  /** …and it carried exactly the saved values: a yes/no, never a value. */
  loginMatchesSaved?: boolean;
  /** …and the bank answered it with this HTTP status. */
  loginStatus?: number;
}

export interface TimingSpan {
  id: number;
  parentId?: number;
  name: string;
  startMs: number;
  /** Absent while running, or when the run ended before the span did (a cancel). */
  endMs?: number;
  attrs: SpanAttrs;
}

export interface SpanHandle {
  /** Open a child span now. */
  child(name: string, attrs?: SpanAttrs): SpanHandle;
  /** Record an already-finished child span from known instants. */
  add(name: string, startMs: number, endMs: number, attrs?: SpanAttrs): void;
  /** Close the span (the first call wins), merging `attrs` into it. */
  end(attrs?: SpanAttrs): void;
  /** Time so far, or the final duration once ended; `undefined` when timing is off. */
  elapsedMs(): number | undefined;
  /** Run `fn` as part of this span: what it logs is placed under it (`SpanWatcher.within`). */
  run<T>(fn: () => T): T;
  /** The recorder's clock (0 when timing is off). */
  now(): number;
}

export interface TimingRecorder {
  now(): number;
  start(name: string, attrs?: SpanAttrs): SpanHandle;
  /** Copies of every span recorded so far, in the order they were opened. */
  spans(): TimingSpan[];
}

/**
 * Told of each span as it opens and closes, so the worker's log can hold the steps of a run that
 * never reaches its report (`./step-log.ts`). The recorder's own spans are what is handed over:
 * read them, never change them.
 */
export interface SpanWatcher {
  opened(span: Readonly<TimingSpan>): void;
  /** `opened` was not called for a span recorded after the fact (`SpanHandle.add`). */
  closed(span: Readonly<TimingSpan>): void;
  within<T>(span: Readonly<TimingSpan>, fn: () => T): T;
}

export function createTimingRecorder(now: () => number, watcher?: SpanWatcher): TimingRecorder {
  const recorded: TimingSpan[] = [];
  let nextId = 1;

  const handleFor = (rec: TimingSpan): SpanHandle => ({
    child: (name, attrs) => open(name, attrs, rec.id),
    add: (name, startMs, endMs, attrs): void => {
      const span = { id: nextId++, parentId: rec.id, name, startMs, endMs, attrs: { ...attrs } };
      recorded.push(span);
      watcher?.closed(span);
    },
    end: (attrs): void => {
      if (rec.endMs !== undefined) return;
      rec.endMs = now();
      if (attrs) Object.assign(rec.attrs, attrs);
      watcher?.closed(rec);
    },
    elapsedMs: () => (rec.endMs ?? now()) - rec.startMs,
    run: (fn) => (watcher ? watcher.within(rec, fn) : fn()),
    now,
  });

  const open = (name: string, attrs: SpanAttrs | undefined, parentId?: number): SpanHandle => {
    const rec: TimingSpan = {
      id: nextId++,
      ...(parentId !== undefined ? { parentId } : {}),
      name,
      startMs: now(),
      attrs: { ...attrs },
    };
    recorded.push(rec);
    watcher?.opened(rec);
    return handleFor(rec);
  };

  return {
    now,
    start: (name, attrs) => open(name, attrs),
    spans: () => recorded.map((s) => ({ ...s, attrs: { ...s.attrs } })),
  };
}

/** The span that records nothing: what every timed step gets when the run is not timed. */
export const NO_SPAN: SpanHandle = {
  child: () => NO_SPAN,
  add: () => {},
  end: () => {},
  elapsedMs: () => undefined,
  run: (fn) => fn(),
  now: () => 0,
};

/** The recorder that records nothing — the default wherever timing is optional. */
export const NO_TIMING: TimingRecorder = {
  now: () => 0,
  start: () => NO_SPAN,
  spans: () => [],
};

/** Run `fn` inside a child span of `parent`, marked `ok`, or `error` if it rejects (rethrown). */
export async function timed<T>(parent: SpanHandle, name: string, fn: () => Promise<T>): Promise<T> {
  const span = parent.child(name);
  try {
    const value = await span.run(fn);
    span.end({ outcome: 'ok' });
    return value;
  } catch (err) {
    span.end({ outcome: 'error' });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// One scrape's login, split by the scraper library's progress events
// ---------------------------------------------------------------------------

/**
 * Collects the first instant of each progress event a scrape emits. `israeli-bank-scrapers`
 * emits, in order: START_SCRAPING, INITIALIZING (twice for a browser scraper), LOGGING_IN,
 * LOGIN_SUCCESS (or LOGIN_FAILED), TERMINATING, END_SCRAPING.
 */
export function createProgressMarks(now: () => number): {
  /** A plain function (not a method), so it can be handed to the scraper on its own. */
  onProgress: (type: string) => void;
  marks: () => Record<string, number>;
} {
  const marks: Record<string, number> = {};
  return {
    onProgress: (type): void => {
      if (!(type in marks)) marks[type] = now();
    },
    marks: () => ({ ...marks }),
  };
}

export interface PhaseSpan {
  name: string;
  startMs: number;
  endMs: number;
  waitsOnUser?: boolean;
}

/**
 * One scrape (`startMs`..`endMs`) split into its steps by its progress marks:
 *  - `login.page`: browser start and the login page loading — for Isracard this includes the
 *    Cloudflare challenge and the owner ticking it (LOGGING_IN only fires once the page is up);
 *  - `login.signin`: the form submitted until LOGIN_SUCCESS — includes an SMS code;
 *  - `login.download`: fetching the data, until TERMINATING;
 *  - `login.close`: closing the browser, until the call returned.
 * A missing later mark ends the last known step at `endMs`. A scrape with no LOGGING_IN (OneZero
 * logs in over an API; or the page never loaded) gets no phases. For an interactive bank the
 * first two steps are marked `waitsOnUser`.
 */
export function scraperPhaseSpans(
  startMs: number,
  endMs: number,
  marks: Record<string, number>,
  interactive: boolean
): PhaseSpan[] {
  if (marks.LOGGING_IN === undefined) return [];
  // Each step ends where the next one's mark arrived; the first missing mark ends the walk.
  const cuts = [startMs];
  for (const mark of PHASE_END_MARKS) {
    const at = marks[mark];
    if (at === undefined) break;
    cuts.push(at);
  }
  cuts.push(endMs);
  return cuts.slice(0, -1).map((from, i) => ({
    name: PHASE_NAMES[i]!,
    startMs: from,
    endMs: cuts[i + 1]!,
    ...(interactive && i < 2 ? { waitsOnUser: true } : {}),
  }));
}

const PHASE_NAMES = ['login.page', 'login.signin', 'login.download', 'login.close'];
/** The progress event that ends each of the first three steps (the last ends at the return). */
const PHASE_END_MARKS = ['LOGGING_IN', 'LOGIN_SUCCESS', 'TERMINATING'];

// ---------------------------------------------------------------------------
// Summary: spans → keyed step durations
// ---------------------------------------------------------------------------

export interface TimingMetric {
  label: string;
  ms: number;
  /** How many spans this step sums (several logins of one credential, pauses); 1 for most. */
  count: number;
  waitsOnUser?: boolean;
}

export interface TimingCounts {
  accounts: number;
  /** Bank scrapes (each one a login). */
  logins: number;
  pauses: number;
}

export interface TimingSummary {
  v: 1;
  /** The run files this summary was built from (one for a run, several for a baseline). */
  runs: string[];
  counts: TimingCounts;
  /** In display order: job, start, setup and its steps, pauses, logins, accounts. */
  metrics: Record<string, TimingMetric>;
}

const SETUP_LABELS: Record<string, string> = {
  'setup.rules': 'rules files',
  'setup.ynab.history': 'YNAB history (payee map)',
  'setup.ynab.categories': 'YNAB categories',
  'setup.ynab.payees': 'YNAB payees',
  'setup.aliases': 'payee aliases',
  'setup.decisions': 'decisions ledger',
  // No longer recorded (DECISIONS #101); kept so reports and baselines from before still read.
  'setup.existingSessions': 'existing sessions',
  'setup.ynab.accounts': 'YNAB accounts',
  'setup.loginHistory': 'login history (retry guard)',
};

const LOGIN_PHASE_LABELS: Record<string, string> = {
  'login.page': 'login page',
  'login.signin': 'sign-in',
  'login.download': 'download',
  'login.close': 'close browser',
};

const ACCOUNT_STEP_LABELS: Record<string, string> = {
  fetch: 'bank fetch',
  pause: 'pause between windows',
  'pause.retry': 'pause before signing in again',
  'fetch.retry': 'bank fetch, signed in again',
  'ynab.history': 'YNAB account history',
  match: 'matching',
  write: 'categorize + write session',
};

/** A metric map with no prototype: keys come from span names, which a report file carries. */
const emptyMetrics = (): Record<string, TimingMetric> =>
  Object.create(null) as Record<string, TimingMetric>;

/**
 * Fold spans into a summary. A span still open is taken to end at `finishedAt`. A report stores
 * only its spans, so every run — old or new — is summarized by the same code when it is read.
 */
export function summarizeSpans(
  spans: TimingSpan[],
  finishedAt: number,
  requestedAt?: number
): TimingSummary {
  const duration = (s: TimingSpan): number => (s.endMs ?? finishedAt) - s.startMs;
  const childrenOf = (s: TimingSpan): TimingSpan[] => spans.filter((c) => c.parentId === s.id);
  const metrics = emptyMetrics();
  const addTo = (key: string, label: string, s: TimingSpan): void => {
    const m = (metrics[key] ??= { label, ms: 0, count: 0 });
    m.ms += duration(s);
    m.count += 1;
    if (s.attrs.waitsOnUser) m.waitsOnUser = true;
  };

  const job = spans.find((s) => s.name === 'job');
  if (job) addTo('job', 'Whole sync', job);
  if (job && requestedAt !== undefined) {
    metrics.start = {
      label: 'Start (request → worker ready)',
      ms: job.startMs - requestedAt,
      count: 1,
    };
  }
  const setup = spans.find((s) => s.name === 'setup');
  if (setup) {
    addTo('setup', 'Setup', setup);
    for (const step of childrenOf(setup)) {
      addTo(step.name, SETUP_LABELS[step.name] ?? step.name, step);
    }
  }
  const pauses = spans.filter((s) => s.name === 'pause');
  // Always present (0 × 0 s when nothing paused), so every run compares on it.
  metrics.pauses = { label: 'Pauses between same-bank logins', ms: 0, count: 0 };
  for (const p of pauses) addTo('pauses', metrics.pauses.label, p);

  const fetches = spans.filter((s) => s.name === 'fetch');
  for (const f of fetches) {
    const provider = f.attrs.provider ?? 'unknown';
    const key = `login:${provider}/${f.attrs.login ?? provider}`;
    addTo(key, `Login ${provider} · ${f.attrs.login ?? provider}`, f);
    for (const phase of childrenOf(f)) {
      addTo(`${key}:${phase.name}`, LOGIN_PHASE_LABELS[phase.name] ?? phase.name, phase);
    }
  }

  const accounts = spans.filter((s) => s.name === 'account');
  for (const a of accounts) {
    const name = a.attrs.accountName ?? a.attrs.accountId ?? 'unknown';
    const key = `account:${name}`;
    addTo(key, `Account ${name}`, a);
    for (const step of childrenOf(a)) {
      const stepName = step.attrs.reason ? `${step.name}.${step.attrs.reason}` : step.name;
      addTo(`${key}:${stepName}`, ACCOUNT_STEP_LABELS[stepName] ?? stepName, step);
    }
  }

  return {
    v: 1,
    runs: [],
    counts: { accounts: accounts.length, logins: fetches.length, pauses: pauses.length },
    metrics,
  };
}

/**
 * Each login's most recent recorded attempt: the outcome of its latest finished `fetch` span,
 * reports given oldest first and each report's spans taken in start order. A fetch that never
 * ended (a cancel) is no attempt result. The retry guard reads this (DECISIONS #96).
 */
export function lastLoginOutcomes(
  reports: ReadonlyArray<Pick<SyncTimingReport, 'spans'>>
): Map<string, SpanOutcome> {
  const outcomes = new Map<string, SpanOutcome>();
  for (const report of reports) {
    const fetches = report.spans
      .filter((s) => s.name === 'fetch' && s.attrs.login !== undefined && s.attrs.outcome)
      .sort((a, b) => a.startMs - b.startMs);
    for (const f of fetches) outcomes.set(f.attrs.login!, f.attrs.outcome!);
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// The report one run writes
// ---------------------------------------------------------------------------

export interface SyncTimingReport {
  v: 1;
  jobId: string | null;
  /** Server clock when the sync was requested (spawn latency = startedAt − requestedAt). */
  requestedAt: number | null;
  startedAt: number;
  finishedAt: number;
  /** The job's lookback start (YYYY-MM-DD), so runs of different lengths are not compared blind. */
  lookbackStart: string | null;
  spans: TimingSpan[];
}

export function buildTimingReport(input: {
  jobId?: string;
  requestedAt?: number;
  lookbackStart?: string;
  spans: TimingSpan[];
  finishedAt: number;
}): SyncTimingReport {
  const job = input.spans.find((s) => s.name === 'job');
  return {
    v: 1,
    jobId: input.jobId ?? null,
    requestedAt: input.requestedAt ?? null,
    startedAt: job?.startMs ?? input.finishedAt,
    finishedAt: input.finishedAt,
    lookbackStart: input.lookbackStart ?? null,
    spans: input.spans,
  };
}

/** The file a report is saved as (`runFileName` of its start and job id). */
export function reportFileName(report: SyncTimingReport): string {
  return runFileName(report.startedAt, report.jobId ?? undefined);
}

/** A report's summary, named after its run file. */
export function summarizeReport(report: SyncTimingReport): TimingSummary {
  const summary = summarizeSpans(report.spans, report.finishedAt, report.requestedAt ?? undefined);
  summary.runs = [reportFileName(report)];
  return summary;
}

// ---------------------------------------------------------------------------
// Baseline (median of runs) and comparison
// ---------------------------------------------------------------------------

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * The steps of several summaries in one order. Each summary keeps its own order, and a step
 * only some of them have goes after every step that comes before it there. Appending it
 * instead would list a new setup step under the last account.
 */
function stepOrder(summaries: Array<Pick<TimingSummary, 'metrics'>>): string[] {
  const keys: string[] = [];
  for (const s of summaries) {
    let at = 0;
    for (const key of Object.keys(s.metrics)) {
      if (!keys.includes(key)) keys.splice(at, 0, key);
      at = Math.max(at, keys.indexOf(key) + 1);
    }
  }
  return keys;
}

/** The median of each step and each count over several runs: a baseline. */
export function medianSummary(summaries: TimingSummary[]): TimingSummary {
  if (summaries.length === 0) throw new Error('medianSummary needs at least one summary');
  const metrics = emptyMetrics();
  for (const key of stepOrder(summaries)) {
    const found = summaries.flatMap((s) => (s.metrics[key] ? [s.metrics[key]] : []));
    metrics[key] = {
      label: found[0]!.label,
      ms: median(found.map((m) => m.ms)),
      count: median(found.map((m) => m.count)),
      ...(found.some((m) => m.waitsOnUser) ? { waitsOnUser: true } : {}),
    };
  }
  return {
    v: 1,
    runs: summaries.flatMap((s) => s.runs),
    counts: {
      accounts: median(summaries.map((s) => s.counts.accounts)),
      logins: median(summaries.map((s) => s.counts.logins)),
      pauses: median(summaries.map((s) => s.counts.pauses)),
    },
    metrics,
  };
}

export interface ComparisonRow {
  key: string;
  label: string;
  baseMs: number | null;
  runMs: number | null;
  deltaMs: number | null;
  pct: number | null;
  waitsOnUser: boolean;
}

export interface Comparison {
  counts: Array<{ name: keyof TimingCounts; base: number; run: number }>;
  rows: ComparisonRow[];
}

export function compareSummaries(baseline: TimingSummary, run: TimingSummary): Comparison {
  const rows = stepOrder([baseline, run]).map((key): ComparisonRow => {
    const base = baseline.metrics[key];
    const now = run.metrics[key];
    const both = base !== undefined && now !== undefined;
    return {
      key,
      label: (now ?? base)!.label,
      baseMs: base?.ms ?? null,
      runMs: now?.ms ?? null,
      deltaMs: both ? now.ms - base.ms : null,
      pct: both && base.ms !== 0 ? Math.round(((now.ms - base.ms) / base.ms) * 100) : null,
      waitsOnUser: base?.waitsOnUser === true || now?.waitsOnUser === true,
    };
  });
  const names: Array<keyof TimingCounts> = ['accounts', 'logins', 'pauses'];
  return {
    counts: names.map((name) => ({ name, base: baseline.counts[name], run: run.counts[name] })),
    rows,
  };
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** A step's duration for a table: `0.4s`, `12.3s`, `1m 05.2s`. */
export function formatSeconds(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  const tenths = Math.round(Math.abs(ms) / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = ((tenths % 600) / 10).toFixed(1);
  return minutes === 0 ? `${sign}${seconds}s` : `${sign}${minutes}m ${seconds.padStart(4, '0')}s`;
}

/** An elapsed time for the sync screen: `41s`, `2m 41s`, `1h 02m`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** A step nested under another: a setup step, a login phase, an account step. */
const isChildKey = (key: string): boolean => key.startsWith('setup.') || key.split(':').length >= 3;

const WAIT_FOOTNOTE =
  '* includes time waiting for you (a "verify you are human" check, an SMS code)';

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

function rowLabel(key: string, label: string, waitsOnUser: boolean | undefined): string {
  return `${isChildKey(key) ? '  ' : ''}${label}${waitsOnUser ? '*' : ''}`;
}

/** A run's (or a baseline's) steps as a terminal table. */
export function formatSummary(summary: Pick<TimingSummary, 'counts' | 'metrics'>): string {
  const { accounts, logins, pauses } = summary.counts;
  const entries = Object.entries(summary.metrics);
  const labels = entries.map(([key, m]) => rowLabel(key, m.label, m.waitsOnUser));
  const width = Math.max(0, ...labels.map((l) => l.length)) + 2;
  const lines = [
    `${plural(accounts, 'account')} · ${plural(logins, 'login')} · ${plural(pauses, 'pause')}`,
    ...entries.map(([, m], i) => {
      const times = m.count > 1 ? ` ×${m.count}` : '';
      return `${labels[i]!.padEnd(width)}${formatSeconds(m.ms)}${times}`;
    }),
  ];
  if (entries.some(([, m]) => m.waitsOnUser)) lines.push(WAIT_FOOTNOTE);
  return lines.join('\n');
}

/** A comparison as a terminal table: step, baseline, this run, change. */
export function formatComparison(comparison: Comparison): string {
  const dash = '—';
  const cells = comparison.rows.map((r) => [
    rowLabel(r.key, r.label, r.waitsOnUser),
    r.baseMs === null ? dash : formatSeconds(r.baseMs),
    r.runMs === null ? dash : formatSeconds(r.runMs),
    r.deltaMs === null
      ? dash
      : `${r.deltaMs > 0 ? '+' : ''}${formatSeconds(r.deltaMs)}${r.pct === null ? '' : ` (${r.pct > 0 ? '+' : ''}${r.pct}%)`}`,
  ]);
  const header = ['Step', 'Baseline', 'This run', 'Change'];
  const widths = header.map(
    (h, col) => Math.max(h.length, ...cells.map((c) => c[col]!.length)) + 2
  );
  const line = (c: string[]): string =>
    c
      .map((cell, col) => cell.padEnd(widths[col]!))
      .join('')
      .trimEnd();
  const lines = [
    comparison.counts.map((c) => `${c.name}: ${c.base} → ${c.run}`).join(' · '),
    line(header),
    ...cells.map(line),
  ];
  if (comparison.rows.some((r) => r.waitsOnUser)) lines.push(WAIT_FOOTNOTE);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Run files (the fs side is `sync-timings-io.ts`)
// ---------------------------------------------------------------------------

/** The timings folder under the project root: the worker writes there, the script reads it. */
export const TIMINGS_DIR = ['data', 'sync-timings'] as const;

const RUN_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}_[A-Za-z0-9]{1,8}\.json$/;

/**
 * `2026-11-14T14-22-45_ab12cd34.json`: the UTC start second and the first 8 letters or digits
 * of the job id — only those, so no id can carry a path into the name.
 */
export function runFileName(startedAt: number, jobId?: string): string {
  const stamp = new Date(startedAt).toISOString().slice(0, 19).replace(/:/g, '-');
  const id = (jobId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return `${stamp}_${id || 'local'}.json`;
}

/** Only run files — never `baseline.json`, a temp file or anything else in the folder. */
export function isRunFileName(name: string): boolean {
  return RUN_FILE.test(name);
}

/** Only the run files among `names`, oldest first (their names sort by start time). */
export function runFilesOldestFirst(names: string[]): string[] {
  return names.filter(isRunFileName).sort();
}

/** The run files to delete so that only the newest `keep` remain. */
export function runFilesToPrune(names: string[], keep: number): string[] {
  const runs = runFilesOldestFirst(names);
  return runs.slice(0, Math.max(0, runs.length - keep));
}
