/**
 * sync-cli.ts — the real bank-sync worker.
 *
 * Spawned by `POST /api/sync` as a detached child process (`src/sync/worker-command.ts`). It reads
 * a JobSpec on stdin and hands it to `runSyncJob` (`src/sync/sync-cli-core.ts`) — the
 * orchestrator that loads the provider/category rules, builds the once-per-run YNAB
 * context, and runs each account SEQUENTIALLY through the tested `runAccountSync`
 * routine. This file is a THIN SHELL around that call: stdin reading, process guards
 * (`worker-lifecycle.ts`), and assembling the real `SyncJobDeps` around the REAL
 * adapters — `ScraperClient` (Puppeteer) and `YnabClient`. Every other helper
 * (`fetchWindowVia`, `makeScraperSelector`, ...) lives in
 * `sync-cli-core.ts`, unit-tested there with fakes.
 *
 * This is the ONLY place Puppeteer is imported, keeping it out of the Next.js bundle
 * (the "puppeteer quarantine"). Diagnostics go to stderr (never forwarded to the
 * client); redacted `SyncEvent` NDJSON (one event per line) goes to stdout.
 *
 * DEMO MODE (`isDemoMode()`, DECISIONS #129): the worker first installs the network guard, checks
 * its cwd is the demo launcher's temporary root, points YNAB at the launcher's loopback stand-in
 * (demo token only), and signs in to the demo bank (`src/demo/demo-bank.ts`) instead of
 * `ScraperClient`. The scraper library is imported LAZILY, only on the real path, so a demo
 * worker never loads it or Puppeteer and never starts a browser
 * (`src/ci/demo-network.test.ts` checks the loaded modules). Everything else is the real worker.
 *
 * Run manually:  echo '<jobspec json>' | npx tsx scripts/sync-cli.ts
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { YnabClient } from '../src/ynab/ynab-client.js';
import {
  prepareJobSpec,
  makeEmitter,
  makeScraperSelector,
  runSyncJob,
  type ScraperFactoryConfig,
  type ScraperPort,
  type SyncJobDeps,
} from '../src/sync/sync-cli-core.js';
import { assertDemoRoot, demoYnabBaseUrl, isDemoMode } from '../src/sync/demo-mode.js';
import { demoThreadPreload, installDemoNetGuardInProcess } from '../src/sync/demo-net-guard.js';
import { loadProviderRules } from '../src/sync/provider-rules.js';
import { loadCategoryRules } from '../src/sync/category-rules-io.js';
import { loadAliasStore } from '../src/sync/payee-aliases.js';
import { loadDecisionLookup } from '../src/sync/sync-decisions-io.js';
import { loadPreferences } from '../src/sync/preferences.js';
import {
  loadPriorSyncSession,
  loadWaitingSyncSession,
  writeSyncSession,
} from '../src/sync/session-writer.js';
import { writeReconcileCheck } from '../src/sync/reconcile-check-io.js';
import { resolveYnabBaseUrl, YNAB_BASE_URL_ENV } from '../src/sync/ynab-base-url.js';
import {
  DIE_FLUSH_MS,
  exitWhenFlushed,
  installWorkerGuards,
  nodeChildProcesses,
  nodeSchedule,
  reportSpawnedChildren,
  workerCrashLine,
  type WorkerGuards,
} from '../src/sync/worker-lifecycle.js';
import { logAsWorker, logEvent, type WorkerLog } from '../src/sync/log-file.js';
import { ynabCallLogger } from '../src/sync/ynab-call-log.js';
import { stepWatcher } from '../src/sync/step-log.js';
import type { JobSpec } from '../src/sync/sync-events.js';
import { currentTrace, runWithTrace, traceFromHeader } from '../src/sync/trace-context.js';
import { createTimingRecorder } from '../src/sync/sync-timings.js';
import { loadLoginOutcomes, recordRunTimings } from '../src/sync/sync-timings-io.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** The real bank adapter: `ScraperClient` (Puppeteer), imported only when it is used. */
async function realScraperFactory(): Promise<(cfg: ScraperFactoryConfig) => ScraperPort> {
  const { ScraperClient } = await import('../mcp-servers/israeli-banks/src/scraper-client.js');
  return (cfg) => new ScraperClient(cfg);
}

/** Demo mode's bank (DECISIONS #129): invented rows, no library, no browser. */
async function demoScraperFactory(
  sleep: (ms: number) => Promise<void>
): Promise<(cfg: ScraperFactoryConfig) => ScraperPort> {
  const { DemoBank } = await import('../src/demo/demo-bank.js');
  return () => new DemoBank({ now: Date.now, sleep });
}

/** Exit with `code` once stdout and stderr have flushed: the worker's one way to end a run. */
const exitAfterOutput = (code: number): void =>
  exitWhenFlushed(code, {
    streams: [process.stdout, process.stderr],
    exit: (c) => process.exit(c),
  });

async function main(): Promise<void> {
  // Demo mode: the network guard goes in before anything else can connect (DECISIONS #129). A
  // worker thread started from here on (esbuild's, for a transform tsx makes after this line)
  // starts with the same guard preloaded.
  const demo = isDemoMode();
  if (demo) {
    const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    await installDemoNetGuardInProcess('worker', { threadPreload: demoThreadPreload(codeRoot) });
  }

  // Guards first — a crash while parsing stdin must still die loudly (the parse failure
  // message is generic by construction, see prepareJobSpec).
  const writeLine = (line: string): void => {
    process.stdout.write(line);
  };
  const guards = installWorkerGuards({
    // `process.on`'s real type is a big pile of per-event overloads; forwarding through
    // one arrow can't select among them structurally, so this is typed off our own
    // narrower `WorkerGuardDeps['proc']` instead, and `process.on` is called positionally.
    proc: {
      on: (event, listener) => process.on(event, listener),
      exit: (code) => process.exit(code),
    },
    stdout: process.stdout,
    getPpid: () => process.ppid,
    writeStderr: (line, flushed) => {
      process.stderr.write(line + '\n', () => flushed?.());
    },
    schedule: nodeSchedule,
    emit: makeEmitter(writeLine),
  });
  // Before anything can spawn: report every child's pid, so the server can kill Chromium's
  // process group (Puppeteer starts it detached) if this worker dies without closing it.
  nodeChildProcesses(reportSpawnedChildren((report) => writeLine(JSON.stringify(report) + '\n')));

  // `prepareJobSpec` parses stdin AND registers every raw credential value with
  // `redact.ts` BEFORE anything else can log or emit text — see its doc comment
  // in `sync-cli-core.ts`.
  const spec = prepareJobSpec(await readStdin());

  // From here on the worker is a step of the request that started the job (DECISIONS #173): each
  // record it logs carries that trace. One written before this line, or by a guard, has none, and
  // the server gives it the job's.
  await runWithTrace(traceFromHeader(spec.traceparent), () => runJob(spec, guards, demo));
}

/** The job itself: build the real adapters, sync, write the timing report, end the process. */
async function runJob(spec: JobSpec, guards: WorkerGuards, demo: boolean): Promise<void> {
  // Records go to stderr like the diagnostics below, for the server to check and write.
  logAsWorker((line) => process.stderr.write(line + '\n'));
  const log: WorkerLog = logEvent;
  const trace = currentTrace();
  log('worker.started', {
    msg: `[sync-cli] worker ${process.pid} started`,
    attrs: {
      pid: process.pid,
      node: process.version,
      kind: spec.kind ?? 'sync',
      accounts: spec.accounts.length,
    },
  });

  // Every run is timed; the report lands in spec.timingsDir (data/sync-timings) when the
  // server names one — see sync-timings-io.ts.
  // Each step is also logged as it opens and ends, for a run that never reaches its report.
  const timer = createTimingRecorder(Date.now, stepWatcher(log));

  // Demo mode: this cwd must be the launcher's temporary root, and YNAB its loopback stand-in
  // with the demo token. Otherwise the test-only loopback override. Either is validated, and a
  // bad value throws into main().catch, before any I/O.
  const baseUrl = demo
    ? demoYnabBaseUrl(
        process.env,
        spec.credentials.ynabAccessToken,
        assertDemoRoot(
          process.cwd(),
          path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
        )
      )
    : resolveYnabBaseUrl(process.env[YNAB_BASE_URL_ENV]);
  const makeScraper = demo
    ? await demoScraperFactory((ms) => guards.sleep(ms))
    : await realScraperFactory();
  const deps: SyncJobDeps = {
    ynab: new YnabClient({
      accessToken: spec.credentials.ynabAccessToken,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      onCall: ynabCallLogger(log),
    }),
    log,
    origin: {
      ...(trace !== undefined ? { traceId: trace.traceId } : {}),
      ...(spec.jobId !== undefined ? { jobId: spec.jobId } : {}),
    },
    scraperFor: makeScraperSelector(makeScraper, spec.credentials.banks, spec.showBrowser),
    loadProviderRules,
    loadCategoryRules,
    loadAliasStore,
    loadDecisionLookup,
    loadPreferences,
    writeSession: writeSyncSession,
    loadWaitingSession: loadWaitingSyncSession,
    loadPriorSession: loadPriorSyncSession,
    writeCheck: writeReconcileCheck,
    // The rejected-sign-in retry guard reads each login's last attempt from the run reports.
    loadLoginOutcomes: () => loadLoginOutcomes(spec.timingsDir),
    // Diagnostic only → stderr, so it never corrupts the NDJSON event stream on stdout.
    logDiag: (line) => process.stderr.write(line + '\n'),
    // Wrapped rather than passed as bare method references — `WorkerGuards` uses method
    // syntax (matching every other injected-port interface in this codebase), and an
    // unbound reference to one trips `@typescript-eslint/unbound-method`.
    sleep: (ms) => guards.sleep(ms),
    now: Date.now,
    isCancelled: () => guards.isCancelled(),
    timer,
  };

  await runSyncJob(spec, deps, (event) => guards.emit(event));
  // A check's report lands in the timings folder's `checks/`: the retry guard reads it, no sync
  // baseline does.
  await recordRunTimings(spec, timer, (line) => deps.logDiag(line));
  guards.finished();
  // The run, its sessions and its timing report are done: end here, once every line has left,
  // never when the event loop drains. A drain waits for every timer still armed in the
  // process, and the scraper library leaves them: a `waitUntil` timeout runs on after its wait
  // succeeded (120 s after a Hapoalim sign-in). The server counts a job busy until this
  // process closes (DECISIONS #76, #132).
  exitAfterOutput(0);
}

main().catch((err) => {
  // Last-resort: redact and report on stderr (server-only); non-zero exit signals the route.
  // Like the guards' lines this is a record with the STACK: a startup crash (stdin
  // parse, config load) happens before any event stream exists, and the stack is what an
  // operator needs then. The record is redacted like any other line. Then the same exit as a
  // finished run, once stdout and stderr have flushed (a pipe write is asynchronous on macOS
  // and Linux, and process.exit drops what is still queued), with DIE_FLUSH_MS as the guards' die()
  // has it: the bound for a flush callback that never comes.
  process.stderr.write(workerCrashLine('main', '[sync-cli] the worker could not run', err) + '\n');
  exitAfterOutput(1);
  setTimeout(() => process.exit(1), DIE_FLUSH_MS);
});
