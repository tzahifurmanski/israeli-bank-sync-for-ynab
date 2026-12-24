/**
 * scripts/service-start.ts — what the macOS login service runs (`npm run service`, DECISIONS
 * #180). launchd starts it as `node --import <tsx's loader>`, never under the `tsx` CLI, which
 * could SIGKILL it before it forwards a signal and leave `next start` running (DECISIONS #83).
 * The logic is `src/launcher/service-run.ts`.
 */
import { spawn } from 'child_process';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { forwardSignalsAndExit } from '../src/launcher/forward-signals.js';
import { ALREADY_RUNNING_PROBE_MS, probeStatus } from '../src/launcher/running-app.js';
import { SERVICE_PORT } from '../src/launcher/service.js';
import { runServiceStart } from '../src/launcher/service-run.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

runServiceStart({
  rootDir: ROOT_DIR,
  nodePath: process.execPath,
  env: process.env,
  out: (line) => console.log(line),
  probe: (port) => probeStatus(port, ALREADY_RUNNING_PROBE_MS),
  start: ({ command, args, cwd, env }) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    forwardSignalsAndExit(child, SERVICE_PORT, process, '[service]');
  },
}).then(
  (code) => {
    if (code !== null) process.exitCode = code;
  },
  (error: unknown) => {
    console.error('[service] fatal error:', error);
    process.exitCode = 1;
  }
);
