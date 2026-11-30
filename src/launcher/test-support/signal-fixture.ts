/**
 * A stand-in launcher for `src/ci/launcher-signals.test.ts`. The test starts it with the
 * `npm run app` command line from the root `package.json`, this file in place of
 * `scripts/app.ts`. It does what the launcher does from step 3 on: spawn the server (not
 * detached, stdio inherited, as `scripts/app.ts` spawns `next start`) and hand it to the same
 * `forwardSignalsAndExit`. No port, no build, no browser, no `op`.
 *
 * The stand-in server prints `server ready <pid> <ppid>` once its signal handlers are in place,
 * prints `server got <SIGNAL>` when one arrives, and then exits 0, as `next start` does.
 */
import { spawn } from 'node:child_process';
import { forwardSignalsAndExit } from '../forward-signals.js';

const STAND_IN_SERVER = `
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    process.stdout.write('server got ' + signal + '\\n', () => process.exit(0));
  });
}
setInterval(() => {}, 60000);
process.stdout.write('server ready ' + process.pid + ' ' + process.ppid + '\\n');
`;

const server = spawn(process.execPath, ['-e', STAND_IN_SERVER], { stdio: 'inherit' });
forwardSignalsAndExit(server, 0);
