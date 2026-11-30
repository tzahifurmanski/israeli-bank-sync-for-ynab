/**
 * A stand-in for `scripts/app.ts`'s first step, for `src/ci/launcher-update-notice.test.ts`
 * (DECISIONS #140). The test starts it with the `npm run app` command line from the root
 * `package.json`, this file in place of `scripts/app.ts`, and a port of its own as the only
 * argument (`scripts/app.ts` always probes 3141, which a test must never touch). It runs the same
 * `attachToRunningApp` the launcher runs, on the real checkout (its git commit, its node_modules),
 * against whatever answers on that port. The browser is the one stand-in: it prints
 * `would open <url>`. It never builds or starts a server: when nothing is attached it prints
 * `not attached: <port state>` and exits 3.
 */
import { attachToRunningApp } from '../running-app.js';

async function main(): Promise<void> {
  const port = Number(process.argv[2]);
  const result = await attachToRunningApp({
    port,
    rootDir: process.cwd(),
    forceBuild: false,
    out: (line) => process.stdout.write(`${line}\n`),
    warn: (line) => process.stderr.write(`${line}\n`),
    openBrowser: (url) => process.stdout.write(`would open ${url}\n`),
  });
  const last = result.attached ? 'attached\n' : `not attached: ${result.state.kind}\n`;
  process.stdout.write(last, () => process.exit(result.attached ? 0 : 3));
}

void main();
