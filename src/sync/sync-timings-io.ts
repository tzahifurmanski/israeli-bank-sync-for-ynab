/**
 * The disk side of the sync timings (`sync-timings.ts` is the pure side): the worker saves one
 * report per run into `data/sync-timings/` (gitignored, like the rest of `data/`), the folder
 * keeps the newest `TIMINGS_KEEP` run files, and `scripts/sync-timings.ts` reads them back to
 * show a run, build a baseline (`baseline.json`, the median of chosen runs) and compare a run
 * against it. Only run-file names (`isRunFileName`) are ever pruned or picked as "latest".
 */
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { logEvent } from './log-file.js';
import { writeJsonAtomic } from './write-json-atomic.js';
import { describeError } from './redact.js';
import type { JobSpec } from './sync-events.js';
import {
  buildTimingReport,
  compareSummaries,
  formatComparison,
  formatSeconds,
  formatSummary,
  lastLoginOutcomes,
  medianSummary,
  reportFileName,
  runFilesOldestFirst,
  runFilesToPrune,
  summarizeReport,
  TIMINGS_DIR,
  type SpanOutcome,
  type SyncTimingReport,
  type TimingRecorder,
  type TimingSummary,
} from './sync-timings.js';

/** Where Claude Code puts a worktree: `<main checkout>/.claude/worktrees/<name>`. */
const WORKTREE_SEGMENT = `${path.sep}.claude${path.sep}worktrees${path.sep}`;

/**
 * The main checkout a worktree's timings folder sits under, or undefined outside a worktree.
 * The app runs from the main checkout, so its reports land there, never in a worktree.
 */
export function mainCheckoutOf(dir: string): string | undefined {
  const at = dir.indexOf(WORKTREE_SEGMENT);
  return at === -1 ? undefined : dir.slice(0, at);
}

/**
 * Where a check job's reports go, inside the timings folder. A check is a sign-in like a sync's,
 * so the retry guard reads it, but it is not a sync run: the baseline, `list` and `compare` read
 * only the folder itself (`listRunFiles` never descends), so they never see it.
 */
export const CHECK_TIMINGS_SUBDIR = 'checks';

/** How many run files the folder keeps (a run file is ~10–40 KB). */
export const TIMINGS_KEEP = 100;
export const BASELINE_FILE = 'baseline.json';

/** Write a run's report as `<dir>/<run file>`, then prune the oldest run files beyond `keep`. */
export async function saveTimingReport(
  dir: string,
  report: SyncTimingReport,
  keep: number = TIMINGS_KEEP
): Promise<string> {
  const file = path.join(dir, reportFileName(report));
  await writeJsonAtomic(file, report);
  for (const old of runFilesToPrune(await readdir(dir), keep)) {
    await rm(path.join(dir, old), { force: true });
  }
  return file;
}

/** The run files in `dir`, oldest first; none when the folder does not exist yet. */
export async function listRunFiles(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return runFilesOldestFirst(names);
}

const isSummary = (value: unknown): value is TimingSummary => {
  const v = value as Partial<TimingSummary> | null;
  return v?.v === 1 && typeof v.metrics === 'object' && typeof v.counts === 'object';
};

const isReport = (value: unknown): value is SyncTimingReport => {
  const v = value as Partial<SyncTimingReport> | null;
  return v?.v === 1 && Array.isArray(v.spans) && typeof v.finishedAt === 'number';
};

/**
 * Each login's most recent recorded attempt, from every run file in `dir` (at most
 * `TIMINGS_KEEP`), for the worker's retry guard (DECISIONS #96). Never throws: no folder, a
 * folder it cannot list, or a file it cannot read is no history, and no history means no retry.
 */
export async function loadLoginOutcomes(
  dir: string | undefined
): Promise<Map<string, SpanOutcome>> {
  if (!dir) return new Map();
  // The sync runs and the check runs, merged by when each finished: a failed check sign-in is as
  // recent a "last attempt" as a failed sync's.
  const reports = [
    ...(await readReports(dir)),
    ...(await readReports(path.join(dir, CHECK_TIMINGS_SUBDIR))),
  ].sort((a, b) => a.finishedAt - b.finishedAt);
  return lastLoginOutcomes(reports);
}

/** The retry guard goes without a part of the history (DECISIONS #96). */
const logUnreadable = (what: string, error: unknown): void =>
  logEvent('worker.history_unreadable', {
    msg: `[timings] could not read ${what}, so its sign-ins are not counted`,
    error,
    code: 'LOGIN_HISTORY_UNREADABLE',
  });

/** Every readable report among the run files in `dir`; none for a folder it cannot list. */
async function readReports(dir: string): Promise<SyncTimingReport[]> {
  let files: string[];
  try {
    files = await listRunFiles(dir);
  } catch (error) {
    logUnreadable(dir, error);
    return [];
  }
  const reports: SyncTimingReport[] = [];
  for (const name of files) {
    try {
      const value = JSON.parse(await readFile(path.join(dir, name), 'utf8')) as unknown;
      if (isReport(value)) reports.push(value);
    } catch (error) {
      logUnreadable(name, error); // no history of that run; the others still count
    }
  }
  return reports;
}

/** One run file. Throws for a file that is not a report (a baseline is not one). */
export async function readTimingReport(file: string): Promise<SyncTimingReport> {
  const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
  if (!isReport(value)) throw new Error(`${file} is not a sync timing report`);
  return value;
}

/** A run report, summarized now (it stores only its spans), or a baseline (a summary itself). */
export async function readTimingSummary(file: string): Promise<TimingSummary> {
  const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
  if (isReport(value)) return summarizeReport(value);
  if (isSummary(value)) return value;
  throw new Error(`${file} is not a sync timing report or baseline`);
}

export async function saveBaseline(dir: string, summary: TimingSummary): Promise<string> {
  const file = path.join(dir, BASELINE_FILE);
  await writeJsonAtomic(file, summary);
  return file;
}

/**
 * The worker's last step: build the run's report from its recorder, save it under the job's
 * `timingsDir`, and log where it went, in one line (stderr → the server terminal and the log).
 * No `timingsDir` → nothing. A failed write is one diagnostic line, never a failed sync.
 */
export async function recordRunTimings(
  spec: Pick<JobSpec, 'jobId' | 'requestedAt' | 'timingsDir' | 'accounts' | 'kind'>,
  timer: TimingRecorder,
  logDiag: (line: string) => void,
  save: (dir: string, report: SyncTimingReport) => Promise<string> = saveTimingReport
): Promise<void> {
  if (!spec.timingsDir) return;
  const lookbackStart = spec.accounts[0]?.startDate;
  const report = buildTimingReport({
    ...(spec.jobId !== undefined ? { jobId: spec.jobId } : {}),
    ...(spec.requestedAt !== undefined ? { requestedAt: spec.requestedAt } : {}),
    ...(lookbackStart !== undefined ? { lookbackStart } : {}),
    spans: timer.spans(),
    finishedAt: timer.now(),
  });
  try {
    // A check's report goes to its own subfolder, so no sync baseline or comparison reads it.
    const dir =
      spec.kind === 'check' ? path.join(spec.timingsDir, CHECK_TIMINGS_SUBDIR) : spec.timingsDir;
    const file = await save(dir, report);
    const { job } = summarizeReport(report).metrics;
    logDiag(`[sync] timings → ${file}${job ? ` (${formatSeconds(job.ms)})` : ''}`);
  } catch (err) {
    logDiag(`[sync] could not write the timing report: ${describeError(err)}`);
  }
}

// ---------------------------------------------------------------------------
// `scripts/sync-timings.ts`
// ---------------------------------------------------------------------------

export const TIMINGS_USAGE = `Usage: npx tsx scripts/sync-timings.ts <command>
  list                          the saved runs, oldest first
  show [run|latest]             one run's steps (default: latest)
  baseline <run> [<run> …]      the median of these runs → ${BASELINE_FILE}
  compare [baseline] [run]      a run against the baseline (defaults: ${BASELINE_FILE}, latest)
A run is a file name in the timings folder, a path, or "latest".`;

/** Run one `sync-timings` command against `dir`; returns the exit code. */
export async function runTimingsCommand(
  argv: string[],
  io: { dir: string; print: (line: string) => void }
): Promise<number> {
  const { dir, print } = io;
  const [command, ...args] = argv;
  const runs = await listRunFiles(dir);
  const noRuns = (): number => {
    print(`No sync timing runs in ${dir} yet.`);
    const main = mainCheckoutOf(dir);
    if (main !== undefined) {
      print(
        `This is a worktree; the app's runs are in ${path.join(main, ...TIMINGS_DIR)}. ` +
          `Run the command from ${main}, or set YNAB_SYNC_PROJECT_ROOT=${main}.`
      );
    }
    return 1;
  };
  /** A run argument → its path: "latest", a bare name in `dir`, or a path. */
  const resolve = (arg: string | undefined): string | null => {
    if (arg === undefined || arg === 'latest') {
      const latest = runs.at(-1);
      return latest === undefined ? null : path.join(dir, latest);
    }
    return arg.includes('/') ? arg : path.join(dir, arg);
  };

  switch (command) {
    case 'list':
      print(runs.join('\n'));
      return 0;
    case 'show': {
      const file = resolve(args[0]);
      if (file === null) return noRuns();
      print(`${path.basename(file)}\n${formatSummary(await readTimingSummary(file))}`);
      return 0;
    }
    case 'baseline': {
      if (args.length === 0) {
        print(TIMINGS_USAGE);
        return 2;
      }
      const files = args.map((a) => resolve(a)!);
      const baseline = medianSummary(await Promise.all(files.map((f) => readTimingSummary(f))));
      const file = await saveBaseline(dir, baseline);
      print(`Baseline of ${files.length} runs → ${file}\n${formatSummary(baseline)}`);
      return 0;
    }
    case 'compare': {
      const baseFile = args[0] === undefined ? path.join(dir, BASELINE_FILE) : resolve(args[0])!;
      const runFile = resolve(args[1]);
      if (runFile === null) return noRuns();
      let baseline: TimingSummary;
      try {
        baseline = await readTimingSummary(baseFile);
      } catch (err) {
        print(`No baseline at ${baseFile} (${describeError(err)}) — run "baseline" first.`);
        return 1;
      }
      const run = await readTimingSummary(runFile);
      print(
        `${path.basename(baseFile)} → ${path.basename(runFile)}\n` +
          formatComparison(compareSummaries(baseline, run))
      );
      return 0;
    }
    default:
      print(TIMINGS_USAGE);
      return 2;
  }
}
