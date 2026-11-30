/**
 * A stand-in for `scripts/demo.ts` that `src/ci/demo-launcher.test.ts` runs with the
 * `npm run demo` command line from the root `package.json`, this file in place of the script.
 * It runs the REAL `runDemoLauncher` with real processes, signals, ports, stand-in YNAB and
 * temporary root, and only two things replaced: there is no build (it reports one with demo
 * support), and the server is a stand-in for `next start`.
 *
 * The stand-in server listens on the port it is given (127.0.0.1), answers
 * `/api/credentials/status` as a demo server when the demo switch is in its environment, and
 * starts a stand-in sync worker the way the real server does (detached, its own group, the
 * demo root as cwd). On SIGINT/SIGTERM it signals that worker's group and exits 130/143, as
 * `next start` does; the worker writes into the root 400 ms after its SIGTERM, as a cancelled
 * worker writes its timing report, so the launcher must wait for it before it removes the root.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { demoThreadPreload, installDemoNetGuardInProcess } from '../../sync/demo-net-guard.js';
import { runDemoLauncher } from '../demo-launcher.js';
import { parseProcessRows } from '../demo-plan.js';

const STAND_IN_WORKER = `
const fs = require('node:fs');
const path = require('node:path');
process.on('SIGTERM', () => {
  setTimeout(() => {
    fs.mkdirSync(path.join(process.cwd(), 'data'), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), 'data', 'late-write.json'), '{}');
    process.exit(0);
  }, 400);
});
setInterval(() => {}, 60000);
`;

const STAND_IN_SERVER = `
const http = require('node:http');
const { spawn } = require('node:child_process');
const port = Number(process.argv[1]);
const root = process.env.YNAB_SYNC_PROJECT_ROOT;
const worker = spawn(process.execPath, ['-e', ${JSON.stringify(STAND_IN_WORKER)}], {
  cwd: root, detached: true, stdio: 'ignore',
});
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.setHeader('connection', 'close');
  res.end(JSON.stringify({
    status: 'ready',
    demo: process.env.YNAB_SYNC_DEMO === '1' ? true : undefined,
    leaked: ['YNAB_TOKEN_REF', 'YNAB_SYNC_TEST_YNAB_BASE_URL'].filter((k) => k in process.env),
  }));
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try { process.kill(-worker.pid, 'SIGTERM'); } catch {}
    server.close();
    process.stdout.write('server got ' + signal + '\\n', () => process.exit(signal === 'SIGINT' ? 130 : 143));
  });
}
server.listen(port, '127.0.0.1', () => {
  process.stdout.write('server ready ' + process.pid + ' ' + worker.pid + '\\n');
});
`;

function listenOnce(port: number): Promise<number | null> {
  return new Promise((done) => {
    const server = net.createServer();
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        done(address !== null && typeof address === 'object' ? address.port : null)
      );
    });
  });
}

void runDemoLauncher({
  argv: process.argv.slice(2),
  checkoutRoot: process.cwd(),
  env: process.env,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => console.error(line),
  installNetGuard: () =>
    installDemoNetGuardInProcess('launcher', { threadPreload: demoThreadPreload(process.cwd()) }),
  build: {
    buildIdMtimeMs: () => 1,
    newestSourceMtimeMs: () => 0,
    hasDemoSupport: () => true,
    probe: () => Promise.resolve({ kind: 'free' }),
    run: () => {
      throw new Error('the fixture never builds');
    },
  },
  isPortFree: async (port) => (await listenOnce(port)) !== null,
  freePort: async () => (await listenOnce(0)) ?? 0,
  startServer: (port, env) =>
    spawn(process.execPath, ['-e', STAND_IN_SERVER, String(port)], { stdio: 'inherit', env }),
  serverStatus: async (port) => {
    try {
      const res = await fetch(`http://localhost:${port}/api/credentials/status`, {
        signal: AbortSignal.timeout(2000),
      });
      return await res.json();
    } catch {
      return undefined;
    }
  },
  openBrowser: (url) => process.stdout.write(`would open ${url}\n`),
  listProcesses: async () =>
    parseProcessRows(
      (await promisify(execFile)('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })).stdout
    ),
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  process: {
    on: (event, listener) => process.on(event, listener),
    exit: (code) => process.exit(code),
  },
});
