/**
 * The launcher's last step (`scripts/app.ts`): pass Ctrl-C and SIGTERM on to `next start`, and
 * exit only once the server has, with the server's code. A launcher that dies before it forwards
 * leaves `next start` serving the port on its own, credentials in memory (DECISIONS #83).
 * `src/ci/launcher-signals.test.ts` runs this function in real processes.
 */
import { describeStartupExit } from './probe.js';

/** What the launcher needs from the server process. A `ChildProcess` is one. */
export interface ServerChild {
  /** Undefined when the spawn failed (then `'error'` comes, and no `'exit'`). */
  pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** What it needs from its own process: `process` itself, or a fake in a test. */
export interface LauncherProcess {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  exit(code: number): void;
}

/** 128 + the signal's number: how a server that handles a signal reports exiting because of it. */
const SIGNAL_EXIT_CODES: Record<'SIGINT' | 'SIGTERM', number> = { SIGINT: 130, SIGTERM: 143 };

export function forwardSignalsAndExit(
  child: ServerChild,
  port: number,
  launcher: LauncherProcess = process,
  tag = '[app]',
  /** Where its lines go: stderr, or the demo launcher's own `err`. */
  report: (line: string) => void = (line) => console.error(line)
): void {
  // The last signal passed on. `next start` handles SIGINT/SIGTERM itself and exits 130/143,
  // which after a forwarded signal is the expected way out, not a failure to explain: no
  // message, but the same code, so `npm run app && next-thing` stops at a Ctrl-C.
  let forwarded: 'SIGINT' | 'SIGTERM' | null = null;
  launcher.on('SIGINT', () => {
    forwarded = 'SIGINT';
    child.kill('SIGINT');
  });
  launcher.on('SIGTERM', () => {
    forwarded = 'SIGTERM';
    child.kill('SIGTERM');
  });

  // A spawn that failed (no `next` binary, say) emits only `'error'`: without a listener that
  // crashes the launcher before it can clean up. With no pid there is no server to wait for.
  // An error from a running server (a signal it could not be sent) is said, and the exit
  // still waits for the server's own.
  child.on('error', (error) => {
    if (child.pid === undefined) {
      report(`${tag} could not start next start: ${error.message}`);
      launcher.exit(1);
      return;
    }
    report(`${tag} next start: ${error.message}`);
  });

  child.on('exit', (code, signal) => {
    if (forwarded !== null && code === SIGNAL_EXIT_CODES[forwarded]) {
      launcher.exit(code);
      return;
    }
    const message = describeStartupExit({ code, signal }, port, tag);
    // Assumes the launcher's stderr is a terminal, as `scripts/app.ts` has it (inherited, so the
    // 1Password prompt can reach it): the write is then synchronous and exiting right after it
    // cannot lose the line. Unlike worker-lifecycle.ts's die(), whose stderr is a pipe, where the
    // write is async and process.exit can drop it. If the launcher is ever run with piped stdio,
    // give this the same wait-for-flush treatment as die().
    if (message !== null) report(message);
    launcher.exit(code ?? (signal ? 1 : 0));
  });
}
