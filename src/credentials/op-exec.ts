/**
 * The ONE `op` process runner for src/credentials/*. Argv only (never a shell string);
 * `input` is delivered on stdin for `--template /dev/stdin` flows so secrets never touch
 * argv. `stdio: 'pipe'` keeps op's stderr off the parent terminal; Node still appends
 * captured stderr to a thrown error's message (which callers rethrow message-only) —
 * plus the small JSON guards the op modules share.
 *
 * Every call is BOUNDED (DECISIONS #130): `execFileSync` blocks the whole process, and in the
 * web server that is every route at once, so an `op` that never answers would freeze the app.
 */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { isDemoMode } from '../sync/demo-mode.js';

export type OpExec = (cmd: string, args: string[], input?: string) => string;

/** Thrown instead of running `op` while demo mode is on (DECISIONS #129). */
export const DEMO_OP_REFUSED =
  'demo mode never runs 1Password (op): the demo has no real credentials';

/**
 * How long one `op` call may take: 120 s. Long enough for a person to notice the 1Password
 * prompt (Touch ID, the system password, or the app's own unlock window), unlock and approve,
 * which is the slowest thing a healthy call waits for; an `op` past that is stuck. Fixed on
 * purpose: no environment variable changes it, only the test seam below.
 */
export const OP_TIMEOUT_MS = 120_000;

/** A call that did not finish within its bound. Its message names the bound and what to do. */
export class OpTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(
      `1Password did not answer within ${formatSeconds(timeoutMs)} seconds, so the app stopped ` +
        `waiting. If 1Password asked you to approve access, approve it (or unlock the 1Password ` +
        `app), then retry.`
    );
    this.name = 'OpTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

function formatSeconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/** Narrows to a non-null, non-array object — the shared JSON-shape guard for parsed `op` output. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True for the error `execFileSync` throws when its `timeout` killed the child. By shape, not
 * `instanceof Error`: the error comes from Node's own realm, which a test sandbox does not share.
 */
function isExecTimeout(error: unknown): boolean {
  return isRecord(error) && error.code === 'ETIMEDOUT';
}

/** What runs the process: `execFileSync`, or a test's stand-in that records the options. */
type ProcessRunner = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding
) => string;

let processRunner: ProcessRunner = execFileSync;

/**
 * TEST SEAM: replace what runs the process, so a test can see the options the production runner
 * passes without starting anything. Returns the function that puts `execFileSync` back.
 */
export function __setOpProcessRunnerForTests(runner: ProcessRunner): () => void {
  const previous = processRunner;
  processRunner = runner;
  return () => {
    processRunner = previous;
  };
}

function runOp(cmd: string, args: string[], input: string | undefined, timeoutMs: number): string {
  try {
    return processRunner(cmd, args, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: timeoutMs,
      // SIGKILL, not the default SIGTERM: execFileSync waits for the child to EXIT, so a child
      // that ignores SIGTERM would keep the process blocked past the bound (measured: 30 s for a
      // 0.3 s bound). SIGKILL cannot be ignored.
      killSignal: 'SIGKILL',
      ...(input !== undefined && { input }),
    });
  } catch (error) {
    // A fixed text, never the exec error: it carries the captured stdout/stderr.
    if (isExecTimeout(error)) throw new OpTimeoutError(timeoutMs);
    throw error;
  }
}

/** The production runner: bounded by {@link OP_TIMEOUT_MS}. */
export function defaultExec(cmd: string, args: string[], input?: string): string {
  // Before anything is spawned: in demo mode no process may reach 1Password, whatever asks
  // (DECISIONS #129). First, before the bounded runner.
  if (isDemoMode()) throw new Error(DEMO_OP_REFUSED);
  return runOp(cmd, args, input, OP_TIMEOUT_MS);
}

/**
 * TEST SEAM: the production runner with another bound, so a test can prove it in milliseconds.
 * It refuses in demo mode too, so no runner can reach 1Password there.
 */
export function __opExecWithTimeoutForTests(timeoutMs: number): OpExec {
  return (cmd, args, input) => {
    if (isDemoMode()) throw new Error(DEMO_OP_REFUSED);
    return runOp(cmd, args, input, timeoutMs);
  };
}

/**
 * The ONE way an `op` failure is rethrown from this module: message only, the raw exec error
 * is NEVER attached as `cause`. execFileSync errors carry `.stdout`/`.stderr`, and op output
 * can include concealed field values; message text is command + op stderr — names, never
 * values. `context` prefixes the message for multi-step failures ("wrote X but Y failed").
 * Being a plain function (no `catch` here) it also keeps ESLint's `preserve-caught-error`
 * ON at every call site — a seventh site cannot silently attach a cause.
 */
export function opFailure(error: unknown, context?: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(context ? `${context} op error: ${message}` : message);
}

/**
 * Run `op <args>` via `exec`, rethrowing any failure through `opFailure`:
 * execFileSync errors carry `.stdout`/`.stderr`, and op output can include
 * secret field values. Message text is command + op stderr — names, never values.
 */
export function execMessageOnly(exec: OpExec, args: string[], input?: string): string {
  try {
    return exec('op', args, input);
  } catch (error) {
    throw opFailure(error);
  }
}
