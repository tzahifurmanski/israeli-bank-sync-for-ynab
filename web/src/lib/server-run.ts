import { logBootId, logEvent, logEventAtExit } from '@sync/log-file';
import { lastServerRun, type ServerRun } from '@sync/log-reader';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';
import type { ConfigFileReport } from '@sync/config-files';
import { isDemoMode } from '@sync/demo-mode';
import webPackage from '../../package.json';
import { loadAccountsConfig } from './accounts-config';
import { serverBuildStamp } from './app-build';
import { isBudgetIdConfigured } from './budget-id';
import { inspectOptionalConfigFiles } from './config-status';

/**
 * What the log says about a server run as a whole (DECISIONS #170): what started, with which
 * configuration, how it ended, how the run before it ended, and any error that nothing caught.
 * `bootServer` (`./server-boot.ts`) calls these once. None of them throws.
 */

/** How the run before this one ended, read before this run writes anything. */
export async function previousServerRun(logDir: string): Promise<ServerRun | null> {
  try {
    return await lastServerRun(logDir, logBootId());
  } catch (error) {
    logEvent('log.unreadable', {
      msg: '[log] the log of earlier runs could not be read, so how the last one ended is unknown',
      code: 'LOG_UNREADABLE',
      error,
    });
    return null;
  }
}

const isPidInUse = (pid: number | null): boolean => {
  if (pid === null || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // silent-ok: the refusal is the answer: the process exists or it does not.
    return (error as NodeJS.ErrnoException).code === 'EPERM'; // it exists, and is not ours
  }
};

/** Say so when the run before this one left no `server.stopped`. */
export function reportPreviousRun(previous: ServerRun | null): void {
  if (!previous || previous.stopped) return;
  const pidInUse = isPidInUse(previous.pid);
  logEvent('server.previous_run_unclean', {
    msg:
      `[server] the previous run ended without saying so; its last record is from ${previous.lastSeen}` +
      (pidInUse ? ', and its process id is in use, so it may still be running' : ''),
    code: 'SERVER_STOPPED_UNCLEANLY',
    attrs: {
      previousBootId: previous.bootId,
      lastSeen: previous.lastSeen,
      pidInUse,
      ...(previous.pid !== null ? { pid: previous.pid } : {}),
    },
  });
}

/** Every config file's state, or null when it could not be found out (which is logged). */
async function configFileReports(): Promise<ConfigFileReport[] | null> {
  try {
    const [accounts, optional] = await Promise.all([
      loadAccountsConfig(),
      inspectOptionalConfigFiles(),
    ]);
    return [accounts.status, ...optional];
  } catch (error) {
    logEvent('config.unusable', {
      msg: '[config] the configuration files could not be checked',
      code: 'CONFIG_FILE_UNUSABLE',
      error,
    });
    return null;
  }
}

const describeReport = ({ file, status, warnings }: ConfigFileReport): string =>
  `${file}: ${status}${warnings?.length ? ` with ${warnings.length} warning(s)` : ''}`;

/** The record a later reader starts from: which code ran, on what, with which configuration. */
export async function reportServerStart(): Promise<void> {
  const stamp = serverBuildStamp();
  const reports = await configFileReports();
  logEvent('server.started', {
    msg: `[server] starting; diagnostics are also written to ${LOG_FILE_RELATIVE_PATH}`,
    attrs: {
      version: webPackage.version,
      build: stamp?.kind ?? 'unknown',
      ...(stamp?.kind === 'build' ? { builtAt: stamp.builtAt } : {}),
      ...(stamp?.kind === 'build' && stamp.commit !== null ? { commit: stamp.commit } : {}),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      pid: process.pid,
      demo: isDemoMode(),
      budgetIdConfigured: isBudgetIdConfigured(),
      configFiles: reports?.map(describeReport).join(', ') ?? 'could not be checked',
    },
  });
  for (const { file, status, reason } of reports ?? []) {
    if (status !== 'invalid') continue;
    logEvent('config.unusable', {
      msg: `[config] ${file} ${reason ?? 'could not be used'}`,
      code: 'CONFIG_FILE_UNUSABLE',
      attrs: { file },
    });
  }
}

/** The part of `process` these listeners need; a test passes its own. */
export type ProcessEvents = Pick<NodeJS.EventEmitter, 'on'>;

/**
 * Record how this run ends, and every error nothing caught. Next prints the latter to the terminal
 * and keeps the server running, so without this the log would not know. The monitor event only
 * observes, and Next listens for unhandled rejections itself, so neither listener changes what
 * happens to the process.
 */
export function watchServerProcess(events: ProcessEvents = process): void {
  const uncaught = (error: unknown, origin: string): void =>
    logEvent('server.uncaught', {
      msg: `[server] an error nothing caught (${origin})`,
      code: 'UNCAUGHT_ERROR',
      error,
      attrs: { origin },
    });
  events.on('uncaughtExceptionMonitor', (error: unknown) => uncaught(error, 'uncaughtException'));
  events.on('unhandledRejection', (reason: unknown) => uncaught(reason, 'unhandledRejection'));
  events.on('exit', (exitCode: number) =>
    logEventAtExit('server.stopped', {
      msg: `[server] stopped (exit code ${exitCode})`,
      attrs: { exitCode, uptimeMs: Math.round(process.uptime() * 1000) },
    })
  );
}
