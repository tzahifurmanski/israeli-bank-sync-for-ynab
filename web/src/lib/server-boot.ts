import path from 'path';
import { configureLogFile, logEvent, logServer } from '@sync/log-file';
import { LOG_DIR_RELATIVE } from '@sync/log-path';
import { newTrace, runWithTrace } from '@sync/trace-context';
import { getProjectRoot } from './project-root';
import { getCredentialStatus, loadCredentials } from './credentials';
import { scheduleSessionPrune } from './session-store';
import { bootDemoMode } from './demo-boot';
import {
  previousServerRun,
  reportPreviousRun,
  reportServerStart,
  watchServerProcess,
  type ProcessEvents,
} from './server-run';

/** Tests only: stand-ins for ending the process and for its events. */
export interface BootDeps {
  exit?: (code: number) => void;
  events?: ProcessEvents;
}

/**
 * What the server does once at boot, called by `src/instrumentation.ts` in the Node runtime only
 * (the edge compile of the hook gets `server-boot.edge-stub.ts`). In order:
 *
 *   0. Demo mode (DECISIONS #129), when its switch is on: the network guard, then the checks
 *      that the root, the YNAB stand-in and the OneZero certificate file are the demo's own
 *      (`bootDemoMode`). A demo that fails a check never serves a page: the refusal goes to the
 *      terminal only, BEFORE the log file is configured, so nothing is written into a root the
 *      demo did not prove is its own. A demo's log file is then `<demo root>/data/logs`, removed
 *      with the root. Off, this step does nothing.
 *   1. Point the log file at `<project root>/data/logs` (DECISIONS #125), first, so every later
 *      line of the boot is in it. A project root that cannot be found leaves the server logging
 *      to its terminal only; it never stops the boot. Then the run's own records
 *      (`./server-run.ts`, DECISIONS #170): what started and with which configuration, whether
 *      the run before it ended cleanly, and listeners for how this one ends.
 *   2. The ONE read of every login from 1Password (`loadCredentials`, which never throws).
 *   3. Start the session retention prune in the background: the boot does not wait for it and
 *      a failure is only logged.
 *
 * The whole boot is one trace, so `npm run logs -- trace <id>` shows it together.
 */
export async function bootServer({
  exit = (code) => process.exit(code),
  events = process,
}: BootDeps = {}): Promise<void> {
  await runWithTrace(newTrace(), async () => {
    let demoLine: string | false;
    try {
      demoLine = await bootDemoMode();
    } catch (error) {
      logServer(
        'error',
        `[demo] refusing to start: ${error instanceof Error ? error.message : String(error)}`
      );
      exit(1);
      return;
    }

    const logDir = configureServerLogFile();
    const previous = logDir === null ? null : await previousServerRun(logDir);
    watchServerProcess(events);
    await reportServerStart();
    reportPreviousRun(previous);
    if (demoLine) logServer('info', demoLine);

    const result = await loadCredentials(); // never throws; failure leaves status 'error' and the server boots
    if (result.status === 'ready') {
      const count = getCredentialStatus().bankItemNames?.length ?? 0;
      logEvent('credentials.loaded', {
        msg: `[credentials] loaded OK (${count} bank item(s))`,
        attrs: { bankItems: count },
      });
    } else {
      logEvent('credentials.load_failed', {
        msg: `[credentials] failed to load: ${result.errorMessage ?? 'unknown error'}`,
        code: 'CREDENTIALS_LOAD_FAILED',
      });
    }

    scheduleSessionPrune('boot');
  });
}

/** What `logRequestError` reads of Next's request and context (`Instrumentation.onRequestError`). */
export interface FailedRequest {
  method: string;
}
export interface FailedRequestContext {
  /** The route's pattern (`/session/[id]`), never the address: no session id, no query. */
  routePath: string;
  routeType: string;
  renderSource?: string | undefined;
}

/**
 * One `request.failed` record for a request that failed on the server, called by Next through
 * `instrumentation.ts`'s `onRequestError`: a page that failed to render, a route handler that
 * threw past its own catch, the proxy. It carries the route's pattern, where it failed, Next's
 * `digest` (the reference the error screen shows, so the two can be matched) and the error, which
 * the log redacts. Never the request's path, query or headers. Next prints its own copy of
 * the error to the terminal as well; this is the one that reaches the log file.
 */
export function logRequestError(
  error: unknown,
  request: FailedRequest,
  context: FailedRequestContext
): void {
  const digest =
    typeof error === 'object' && error !== null && 'digest' in error ? error.digest : undefined;
  const { routePath, routeType, renderSource } = context;
  const where = renderSource ? `${routeType}, ${renderSource}` : routeType;
  const reference = typeof digest === 'string' ? `; reference ${digest}` : '';
  logEvent('request.failed', {
    msg: `[request] ${request.method} ${routePath} failed (${where})${reference}`,
    code: 'REQUEST_UNHANDLED',
    error,
    attrs: {
      method: request.method,
      route: routePath,
      routeType,
      renderSource,
      digest: typeof digest === 'string' ? digest : undefined,
    },
  });
}

/** Configure this process's log file under the project root: its directory, or null. Never throws. */
export function configureServerLogFile(): string | null {
  try {
    const dir = path.join(getProjectRoot(), ...LOG_DIR_RELATIVE.split('/'));
    configureLogFile({ dir });
    return dir;
  } catch (error) {
    logServer(
      'error',
      '[log] no log file: the project root was not found, so this terminal is the only log',
      {
        error,
      }
    );
    return null;
  }
}
