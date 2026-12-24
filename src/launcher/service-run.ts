/**
 * What the login service runs (`scripts/service-start.ts`, DECISIONS #180). It never builds,
 * opens no browser and never calls `op` (the server's boot does). It leaves a port that is held
 * to whoever holds it, so it cannot fight an app started by hand (DECISIONS #140).
 */
import { statSync, truncateSync } from 'node:fs';
import path from 'node:path';
import { watchedSourceRoots } from './build-freshness.js';
import { shouldRebuild } from './decide.js';
import { buildIdMtimeMs, newestMtimeMs } from './fs-scan.js';
import { withNextTelemetryOff } from './next-env.js';
import { classifyPort, type ProbeOutcome } from './probe.js';
import { SERVICE_PORT, serviceBinDir, serviceLogPath, serviceServerCommand } from './service.js';

const TAG = '[service]';

/** How large the agent's output file may grow before a start empties it. */
export const SERVICE_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface ServiceStartDeps {
  rootDir: string;
  /** The Node that is running this, which also runs the server. */
  nodePath: string;
  env: Readonly<Record<string, string | undefined>>;
  out(line: string): void;
  probe(port: number): Promise<ProbeOutcome>;
  start(command: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }): void;
}

/** launchd appends to the file and never rotates it. */
function trimLog(file: string): void {
  try {
    if (statSync(file).size > SERVICE_LOG_MAX_BYTES) truncateSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Starts the server and returns null, or returns the exit code when it must not. That code is 0:
 * launchd restarts a failed start, and none of these is helped by trying again.
 */
export async function runServiceStart(deps: ServiceStartDeps): Promise<number | null> {
  const { rootDir } = deps;
  trimLog(serviceLogPath(rootDir));
  const say = (line: string): void => deps.out(`${TAG} ${new Date().toISOString()} ${line}`);

  const state = classifyPort(await deps.probe(SERVICE_PORT));
  if (state.kind !== 'free' && state.kind !== 'unknown') {
    const holder = state.kind === 'this-app' ? 'the app is already running' : 'the port is taken';
    say(`not starting: ${holder} on port ${SERVICE_PORT}.`);
    return 0;
  }

  const build = shouldRebuild({
    buildIdMtimeMs: buildIdMtimeMs(path.join(rootDir, 'web')),
    newestSourceMtimeMs: Math.max(0, ...watchedSourceRoots(rootDir).map(newestMtimeMs)),
    forceBuild: false,
  });
  if (build.reason === 'first build') {
    say('not starting: there is no web build. Run `npm run build`, then log in again.');
    return 0;
  }
  if (build.rebuild) {
    say('the build is older than the sources; starting it. To rebuild, run `npm run build`.');
  }

  const env = withNextTelemetryOff({
    ...deps.env,
    // launchd's PATH has neither `node` nor `op`; install linked both here.
    PATH: [serviceBinDir(rootDir), deps.env.PATH ?? ''].join(path.delimiter),
  }) as NodeJS.ProcessEnv;
  say('starting the server.');
  deps.start({ ...serviceServerCommand(rootDir, deps.nodePath), env });
  return null;
}
