/**
 * How the server starts the sync worker — the ONE definition. `web/src/lib/sync-jobs.ts`
 * spawns exactly this, and `src/ci/worker-spawn.test.ts` spawns the same thing, so the
 * real-process tests can never drift from what production runs.
 *
 * The worker runs as `node --import <tsx's loader> scripts/sync-cli.ts`: ONE process, the
 * worker itself, that the server spawns, signals and waits for. Never the `tsx` CLI
 * (`node_modules/.bin/tsx`): that is a SUPERVISOR process which runs the script in a child
 * and relays signals to it — on SIGTERM it waits 30 ms for the child to report the signal,
 * re-sends it if no report came, then SIGKILLs the child and exits 128 + 15 = 143 after
 * another 30 ms. The server SIGTERMs the whole process group (`killJobGroup`), so the worker
 * got the signal twice whenever it answered late (a busy or descheduled event loop), and a
 * second SIGTERM that lands while Node is already exiting kills it outright. The worker's
 * parent was also the supervisor, not the server, so the ppid poll in `worker-lifecycle.ts`
 * could never see the server die. DECISIONS #81.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface WorkerCommand {
  /** The executable to spawn. */
  command: string;
  /** Its arguments, ending with the worker script. */
  args: string[];
}

/**
 * The command line that runs the sync worker for the project at `projectRoot`, on the Node
 * binary that is running the caller (the server). tsx's loader is the module `node --import
 * tsx` loads (the package's `.` export), given as an absolute file URL because the worker's
 * cwd need not hold `node_modules` (the real-process tests run it in a temp dir);
 * `worker-command.test.ts` pins it to what Node resolves for `tsx`.
 */
export function workerCommand(projectRoot: string): WorkerCommand {
  const loader = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  return {
    command: process.execPath,
    args: [
      '--import',
      pathToFileURL(loader).href,
      path.join(projectRoot, 'scripts', 'sync-cli.ts'),
    ],
  };
}
