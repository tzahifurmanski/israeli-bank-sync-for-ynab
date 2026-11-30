/**
 * scripts/demo-thread-guard.ts — the network guard inside a demo worker thread (DECISIONS #129).
 *
 * Never run directly. A demo process under tsx (the launcher, the sync worker) hands every worker
 * thread it starts from a file this file as an `--import` preload, after tsx's loader
 * (`demoThreadPreload` in `src/sync/demo-net-guard.ts`), so the thread has the same guard as its
 * process before its first line: no connection, lookup or datagram off this machine, and its own
 * threads preloaded the same way. esbuild starts such a thread when tsx transforms a module after
 * the process's guard is in.
 *
 * A thread reports only when it refused something (its process reports everything it saw), so a
 * transform thread adds nothing to the worker's stderr.
 */
import { writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoThreadPreload, installDemoNetGuardInProcess } from '../src/sync/demo-net-guard.js';

const checkoutRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

await installDemoNetGuardInProcess('worker thread', {
  threadPreload: demoThreadPreload(checkoutRoot),
  report: (line, refused) => {
    if (refused > 0) writeSync(2, `${line}\n`);
  },
});
