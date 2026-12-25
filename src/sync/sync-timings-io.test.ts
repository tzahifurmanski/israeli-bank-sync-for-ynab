import { jest } from '@jest/globals';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  saveTimingReport,
  listRunFiles,
  readTimingSummary,
  saveBaseline,
  recordRunTimings,
  runTimingsCommand,
  loadLoginOutcomes,
  BASELINE_FILE,
  CHECK_TIMINGS_SUBDIR,
} from './sync-timings-io.js';
import {
  buildTimingReport,
  summarizeReport,
  createTimingRecorder,
  type SyncTimingReport,
  type TimingSpan,
  type TimingSummary,
} from './sync-timings.js';
import { jobSpec, accountInput, recordsLoggedBy } from './test-support/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'sync-timings-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const DAY = Date.parse('2026-11-14T10:00:00.000Z');

/** A one-job report whose whole sync took `ms`, started `startOffsetMs` after DAY. */
function report(
  ms: number,
  startOffsetMs = 0,
  jobId = 'abcdef12-0000',
  more: TimingSpan[] = []
): SyncTimingReport {
  const start = DAY + startOffsetMs;
  const spans: TimingSpan[] = [
    { id: 1, name: 'job', startMs: start, endMs: start + ms, attrs: {} },
    ...more,
  ];
  return buildTimingReport({ jobId, spans, finishedAt: start + ms });
}

async function writeJson(name: string, value: unknown): Promise<void> {
  await writeFile(path.join(dir, name), JSON.stringify(value));
}

describe('saveTimingReport', () => {
  it('writes the report under its run-file name, creating the folder, and returns the path', async () => {
    const target = path.join(dir, 'nested', 'sync-timings');
    const r = report(1000);
    const file = await saveTimingReport(target, r);
    expect(file).toBe(path.join(target, '2026-11-14T10-00-00_abcdef12.json'));
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(r);
  });

  it('keeps only the newest run files, and never deletes the baseline or other files', async () => {
    await writeJson(BASELINE_FILE, { v: 1 });
    await writeJson('notes.json', {});
    for (let i = 0; i < 3; i++) await saveTimingReport(dir, report(1000, i * 60_000, `job${i}`));
    expect((await readdir(dir)).sort()).toEqual([
      '2026-11-14T10-00-00_job0.json',
      '2026-11-14T10-01-00_job1.json',
      '2026-11-14T10-02-00_job2.json',
      BASELINE_FILE,
      'notes.json',
    ]);
    await saveTimingReport(dir, report(1000, 3 * 60_000, 'job3'), 2);
    expect((await readdir(dir)).sort()).toEqual([
      '2026-11-14T10-02-00_job2.json',
      '2026-11-14T10-03-00_job3.json',
      BASELINE_FILE,
      'notes.json',
    ]);
  });
});

describe('listRunFiles', () => {
  it('lists the run files oldest first, ignoring everything else', async () => {
    await writeJson('2026-11-15T00-00-00_b.json', {});
    await writeJson('2026-11-14T00-00-00_a.json', {});
    await writeJson(BASELINE_FILE, {});
    expect(await listRunFiles(dir)).toEqual([
      '2026-11-14T00-00-00_a.json',
      '2026-11-15T00-00-00_b.json',
    ]);
  });

  it('answers an empty list for a folder that does not exist yet', async () => {
    expect(await listRunFiles(path.join(dir, 'missing'))).toEqual([]);
  });
  it('passes on any other read error (the path is a file, not a folder)', async () => {
    await writeJson('not-a-folder', {});
    await expect(listRunFiles(path.join(dir, 'not-a-folder'))).rejects.toThrow('ENOTDIR');
  });
});

describe('readTimingSummary', () => {
  it('reads the summary out of a run report', async () => {
    const file = await saveTimingReport(dir, report(5000));
    expect((await readTimingSummary(file)).metrics.job).toMatchObject({ ms: 5000 });
  });

  it('reads a baseline, which is a summary itself', async () => {
    const summary = summarizeReport(report(7000));
    const file = await saveBaseline(dir, summary);
    expect(file).toBe(path.join(dir, BASELINE_FILE));
    expect(await readTimingSummary(file)).toEqual(summary);
  });

  it('refuses a file that is neither', async () => {
    await writeJson('2026-11-14T00-00-00_x.json', { v: 2, metrics: {} });
    await expect(readTimingSummary(path.join(dir, '2026-11-14T00-00-00_x.json'))).rejects.toThrow(
      'not a sync timing report'
    );
  });
});

describe('recordRunTimings', () => {
  const timedRun = (): ReturnType<typeof createTimingRecorder> => {
    let t = DAY;
    const timer = createTimingRecorder(() => t);
    const job = timer.start('job');
    t += 90_000;
    job.end();
    return timer;
  };

  it('writes nothing when the job names no timings folder', async () => {
    const lines: string[] = [];
    await recordRunTimings(jobSpec(), timedRun(), (l) => lines.push(l));
    expect(lines).toEqual([]);
  });

  it('saves the report with the job id, request time and lookback start, and logs where it is', async () => {
    const lines: string[] = [];
    const spec = jobSpec({
      jobId: 'feedbeef-1234',
      requestedAt: DAY - 800,
      timingsDir: dir,
      accounts: [accountInput({ startDate: '2026-10-15' })],
    });
    await recordRunTimings(spec, timedRun(), (l) => lines.push(l));
    const [file] = await listRunFiles(dir);
    const saved = JSON.parse(await readFile(path.join(dir, file!), 'utf8')) as SyncTimingReport;
    expect(saved).toMatchObject({
      jobId: 'feedbeef-1234',
      requestedAt: DAY - 800,
      lookbackStart: '2026-10-15',
    });
    expect(summarizeReport(saved).metrics.start).toMatchObject({ ms: 800 });
    expect(lines.join('\n')).toContain(`timings → ${path.join(dir, file!)}`);
    // One line: the table is in the report, and `npm run logs -- job` prints it from there.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('1m 30.0s');
    expect(lines[0]).not.toContain('\n');
  });

  it("saves a check job's report in checks/, where no sync run list sees it", async () => {
    const spec = jobSpec({ kind: 'check', jobId: 'cafe0001-0000', timingsDir: dir });
    await recordRunTimings(spec, timedRun(), () => {});

    expect(await listRunFiles(dir)).toEqual([]);
    expect(await listRunFiles(path.join(dir, CHECK_TIMINGS_SUBDIR))).toHaveLength(1);
  });

  it('logs one line and carries on when the report cannot be written', async () => {
    const lines: string[] = [];
    const spec = jobSpec({ timingsDir: dir });
    await recordRunTimings(
      spec,
      timedRun(),
      (l) => lines.push(l),
      () => Promise.reject(new Error('disk full'))
    );
    expect(lines).toEqual(['[sync] could not write the timing report: disk full']);
  });
});

describe('runTimingsCommand', () => {
  async function run(argv: string[]): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    const code = await runTimingsCommand(argv, { dir, print: (l) => out.push(l) });
    return { code, out: out.join('\n') };
  }

  it('does not list, show or compare a check run saved in checks/', async () => {
    await saveTimingReport(dir, report(1000, 0, 'sync'));
    await saveTimingReport(path.join(dir, CHECK_TIMINGS_SUBDIR), report(9000, 60_000, 'check'));

    expect((await run(['list'])).out).toBe('2026-11-14T10-00-00_sync.json');
    expect((await run(['show'])).out).toContain('_sync.json');
  });

  it('lists the run files', async () => {
    await saveTimingReport(dir, report(1000));
    expect(await run(['list'])).toEqual({ code: 0, out: '2026-11-14T10-00-00_abcdef12.json' });
  });

  it('shows the latest run by default', async () => {
    await saveTimingReport(dir, report(1000, 0, 'old'));
    await saveTimingReport(dir, report(65_200, 60_000, 'new'));
    const { code, out } = await run(['show']);
    expect(code).toBe(0);
    expect(out).toContain('2026-11-14T10-01-00_new.json');
    expect(out).toMatch(/Whole sync\s+1m 05\.2s/);
  });

  it('shows a named run file from the folder', async () => {
    await saveTimingReport(dir, report(1000, 0, 'old'));
    await saveTimingReport(dir, report(2000, 60_000, 'new'));
    expect((await run(['show', '2026-11-14T10-00-00_old.json'])).out).toMatch(/Whole sync\s+1\.0s/);
  });

  it('says so when there is no run to show', async () => {
    expect(await run(['show'])).toEqual({ code: 1, out: `No sync timing runs in ${dir} yet.` });
  });

  it('in a worktree with no runs, says where the app’s own runs are and how to read them', async () => {
    // The app runs from the main checkout, so its reports land there, never in a worktree.
    const main = path.join(dir, 'project');
    const worktreeDir = path.join(
      main,
      '.claude',
      'worktrees',
      'some-task',
      'data',
      'sync-timings'
    );
    const out: string[] = [];
    const code = await runTimingsCommand(['compare'], {
      dir: worktreeDir,
      print: (l) => out.push(l),
    });

    expect(code).toBe(1);
    expect(out).toEqual([
      `No sync timing runs in ${worktreeDir} yet.`,
      `This is a worktree; the app's runs are in ${path.join(main, 'data', 'sync-timings')}. ` +
        `Run the command from ${main}, or set YNAB_SYNC_PROJECT_ROOT=${main}.`,
    ]);
  });

  it('builds the baseline as the median of the named runs, and prints it', async () => {
    for (const [i, ms] of [300, 100, 200].entries()) {
      await saveTimingReport(dir, report(ms * 1000, i * 60_000, `r${i}`));
    }
    const runs = await listRunFiles(dir);
    const { code, out } = await run(['baseline', ...runs]);
    expect(code).toBe(0);
    const baseline = JSON.parse(
      await readFile(path.join(dir, BASELINE_FILE), 'utf8')
    ) as TimingSummary;
    expect(baseline.metrics.job).toMatchObject({ ms: 200_000 });
    expect(baseline.runs).toEqual(runs);
    expect(out).toContain(`Baseline of 3 runs → ${path.join(dir, BASELINE_FILE)}`);
    expect(out).toMatch(/Whole sync\s+3m 20\.0s/);
  });

  it('refuses a baseline with no runs', async () => {
    expect((await run(['baseline'])).code).toBe(2);
  });

  it('compares the latest run against the baseline by default', async () => {
    await saveBaseline(dir, summarizeReport(report(400_000)));
    await saveTimingReport(dir, report(200_000, 60_000, 'after'));
    const { code, out } = await run(['compare']);
    expect(code).toBe(0);
    expect(out).toContain(`${BASELINE_FILE} → 2026-11-14T10-01-00_after.json`);
    expect(out).toMatch(/Whole sync\s+6m 40\.0s\s+3m 20\.0s\s+-3m 20\.0s \(-50%\)/);
  });

  it('compares two named files, one given by path', async () => {
    const a = await saveTimingReport(dir, report(10_000, 0, 'a'));
    await saveTimingReport(dir, report(5000, 60_000, 'b'));
    const { out } = await run(['compare', a, '2026-11-14T10-01-00_b.json']);
    expect(out).toMatch(/Whole sync\s+10\.0s\s+5\.0s\s+-5\.0s \(-50%\)/);
  });

  it('says so when there is no baseline to compare against', async () => {
    await saveTimingReport(dir, report(1000));
    const { code, out } = await run(['compare']);
    expect(code).toBe(1);
    expect(out).toContain('No baseline');
  });

  it('prints the usage for an unknown or missing command', async () => {
    expect((await run(['bogus'])).code).toBe(2);
    expect((await run([])).out).toContain('Usage');
  });
});

// DECISIONS #96: the worker's retry guard reads each login's last attempt from the run files.
describe('loadLoginOutcomes', () => {
  const HOUR = 3_600_000;
  /** A run `hours` after DAY whose one Visa Cal login ended with `outcome`. */
  const runWith = (hours: number, login: string, outcome: 'ok' | 'error'): SyncTimingReport =>
    report(5000, hours * HOUR, `job${hours}`, [
      {
        id: 2,
        parentId: 1,
        name: 'fetch',
        startMs: DAY + hours * HOUR + 10,
        endMs: DAY + hours * HOUR + 4000,
        attrs: { provider: 'visaCal', login, outcome },
      },
    ]);

  it("folds every run file, oldest first, into each login's last outcome", async () => {
    await saveTimingReport(dir, runWith(2, 'Visa-A', 'ok'));
    await saveTimingReport(dir, runWith(3, 'Visa-A', 'error'));
    await saveTimingReport(dir, runWith(1, 'Visa-B', 'ok'));

    expect(await loadLoginOutcomes(dir)).toEqual(
      new Map([
        ['Visa-B', 'ok'],
        ['Visa-A', 'error'],
      ])
    );
  });

  it('counts a check run in checks/ as a login attempt, by when it finished', async () => {
    const checks = path.join(dir, CHECK_TIMINGS_SUBDIR);
    // A failed check sign-in after a good sync turns the last outcome to error...
    await saveTimingReport(dir, runWith(2, 'Visa-A', 'ok'));
    await saveTimingReport(checks, runWith(3, 'Visa-A', 'error'));
    expect(await loadLoginOutcomes(dir)).toEqual(new Map([['Visa-A', 'error']]));

    // ...and a good sync after that failed check turns it back.
    await saveTimingReport(dir, runWith(4, 'Visa-A', 'ok'));
    expect(await loadLoginOutcomes(dir)).toEqual(new Map([['Visa-A', 'ok']]));
  });

  it('skips a run file it cannot read or parse, says so, and never throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await saveTimingReport(dir, runWith(1, 'Visa-A', 'ok'));
    await writeFile(path.join(dir, '2026-11-14T21-00-00_deadbeef.json'), '{not json');
    await writeJson('2026-11-14T22-00-00_cafebabe.json', { v: 2 });

    expect(await loadLoginOutcomes(dir)).toEqual(new Map([['Visa-A', 'ok']]));
    expect(warn.mock.calls.map(([text]) => String(text))).toEqual([
      expect.stringContaining('2026-11-14T21-00-00_deadbeef.json'),
    ]);
    warn.mockRestore();
  });

  it('logs a file it cannot use under its own event and code', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await writeFile(path.join(dir, '2026-11-14T21-00-00_deadbeef.json'), '{not json');
    const records = await recordsLoggedBy(() => loadLoginOutcomes(dir));
    warn.mockRestore();
    expect(records.map((r) => [r.event, r.level, r.error?.code])).toEqual([
      ['worker.history_unreadable', 'warn', 'LOGIN_HISTORY_UNREADABLE'],
    ]);
  });

  it('answers no history without a word for a missing folder, and says it for one it cannot list', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await loadLoginOutcomes(path.join(dir, 'missing'))).toEqual(new Map());
    expect(await loadLoginOutcomes(undefined)).toEqual(new Map());
    expect(warn).not.toHaveBeenCalled();
    const file = path.join(dir, 'a-file');
    await writeFile(file, 'x');
    expect(await loadLoginOutcomes(file)).toEqual(new Map());
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
