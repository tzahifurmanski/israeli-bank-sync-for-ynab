/**
 * Pure classification for `scripts/app.ts`'s port probe and child-exit handling —
 * extracted so "what does this rejection MEAN" is unit-tested without a socket.
 *
 * The rejection shapes were MEASURED against Node 26's fetch (undici), not assumed
 * (see probe.test.ts): a refused connect is `TypeError: fetch failed` whose `cause.code`
 * is `ECONNREFUSED` (on this machine `localhost` resolves to both `::1` and `127.0.0.1`,
 * so the cause is actually an `AggregateError` wrapping both connect attempts — but Node
 * also sets `.code` directly on that AggregateError, so a plain `'code' in cause` check
 * finds it without needing to dig into `cause.errors[]`); an `AbortSignal.timeout`
 * rejection is a DOMException named `TimeoutError`. A timeout means a listener ACCEPTED
 * the connection and did not answer in time — the port is taken (typically this app
 * still inside its boot-time 1Password prompt, which blocks every request until it
 * settles) — so it must never read as "free": that misread is what sent a second
 * `npm run app` straight into EADDRINUSE with no hint.
 *
 * Classification below duck-types (`name`/`message`/`cause` presence) rather than using
 * `instanceof Error` — MEASURED that a `DOMException` built inside Jest's `node` test
 * environment is NOT `instanceof Error` there (a VM-context realm split; the same
 * construction under plain `npx tsx` IS `instanceof Error`), so an `instanceof` gate would
 * pass in production and silently fail every TimeoutError-shaped test.
 */

export type ProbeFailure = 'timeout' | 'refused' | 'other';

export type ProbeOutcome =
  { reachable: true; body: unknown } | { reachable: false; failure: ProbeFailure; detail: string };

export type PortState =
  | { kind: 'this-app'; status: string }
  | { kind: 'foreign' }
  | { kind: 'slow' }
  | { kind: 'free' }
  | { kind: 'unknown'; detail: string };

export interface ProbeOptions {
  port: number;
  /** The already-running probe's timeout; named in the "slow" message. */
  timeoutMs: number;
}

interface ErrorLike {
  name: string;
  message: string;
  cause?: unknown;
}

function isErrorLike(value: unknown): value is ErrorLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

export function classifyProbeError(error: unknown): { failure: ProbeFailure; detail: string } {
  if (!isErrorLike(error)) return { failure: 'other', detail: String(error) };
  if (error.name === 'TimeoutError') return { failure: 'timeout', detail: error.name };
  const code = causeCode(error);
  if (code === 'ECONNREFUSED') return { failure: 'refused', detail: code };
  return { failure: 'other', detail: code ?? `${error.name}: ${error.message}` };
}

function causeCode(error: ErrorLike): string | null {
  const { cause } = error;
  if (
    cause !== null &&
    typeof cause === 'object' &&
    'code' in cause &&
    typeof cause.code === 'string'
  ) {
    return cause.code;
  }
  return null;
}

export interface StatusBody {
  status: string | undefined;
  errorMessage: string | undefined;
}

const MAX_STATUS_BODY_FIELD_LENGTH = 200;

/**
 * Strips terminal control bytes and caps length before a string is printed. The listener
 * on :3141 is unauthenticated (`readStatusBody` has no way to know it's really this app
 * until after it prints), so an unbounded string carrying ANSI/OSC escape sequences or
 * embedded newlines could otherwise reach the developer's real terminal (a local-only,
 * low-impact spoofing vector). Removes every C0 control char (U+0000–U+001F, which
 * includes ESC/U+001B — the introducer for every ANSI/OSC sequence — and newline/tab),
 * DEL (U+007F), and C1 controls (U+0080–U+009F); a code-point loop rather than a regex so
 * no control-character pattern ever lands in source (ESLint's `no-control-regex`).
 */
export function cleanTerminalText(value: string): string {
  let cleaned = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (!isControl) cleaned += ch;
  }
  return cleaned.length > MAX_STATUS_BODY_FIELD_LENGTH
    ? `${cleaned.slice(0, MAX_STATUS_BODY_FIELD_LENGTH)}…`
    : cleaned;
}

/**
 * The two fields the launcher reads from `/api/credentials/status` — narrowed by `typeof`,
 * never cast; the process on the other end of the port might not even be this app (a body
 * that isn't a JSON object at all, or is JSON but not this shape, yields both fields
 * undefined, which `classifyPort` reads as "foreign"). Both fields are also cleaned for
 * terminal printing (`cleanTerminalText`) — control bytes stripped, length capped —
 * because the listener on :3141 is unauthenticated.
 */
export function readStatusBody(body: unknown): StatusBody {
  if (body === null || typeof body !== 'object') {
    return { status: undefined, errorMessage: undefined };
  }
  const status = 'status' in body && typeof body.status === 'string' ? body.status : undefined;
  const errorMessage =
    'errorMessage' in body && typeof body.errorMessage === 'string' ? body.errorMessage : undefined;
  return {
    status: status === undefined ? undefined : cleanTerminalText(status),
    errorMessage: errorMessage === undefined ? undefined : cleanTerminalText(errorMessage),
  };
}

export function classifyPort(outcome: ProbeOutcome): PortState {
  if (outcome.reachable) {
    const { status } = readStatusBody(outcome.body);
    return status === undefined ? { kind: 'foreign' } : { kind: 'this-app', status };
  }
  switch (outcome.failure) {
    case 'timeout':
      return { kind: 'slow' };
    case 'refused':
      return { kind: 'free' };
    case 'other':
      return { kind: 'unknown', detail: outcome.detail };
  }
}

/** The line to print (then exit 1) when the port cannot be used; null when the launcher may go on. */
export function describeBlockedPort(
  state: PortState,
  { port, timeoutMs }: ProbeOptions
): string | null {
  switch (state.kind) {
    case 'foreign':
      return `[app] something else is listening on port ${port} (not this app) — find it with: lsof -ti :${port}`;
    case 'slow':
      return (
        `[app] port ${port} accepted the connection but did not answer within ${timeoutMs / 1000} s — ` +
        `a server is there but not serving yet: probably this app still starting (waiting on the 1Password ` +
        `prompt in its own terminal?) or hung. Wait for it, or find it with: lsof -ti :${port}`
      );
    case 'this-app':
    case 'free':
    case 'unknown':
      return null;
  }
}

/** A warning to print before starting anyway; only the `unknown` probe failure earns one. */
export function describeProbeWarning(state: PortState, port: number): string | null {
  return state.kind === 'unknown'
    ? `[app] could not probe port ${port} (${state.detail}) — starting anyway; if next start fails, its log says why.`
    : null;
}

/**
 * What to print when the `next start` child exits. A forwarded SIGINT/SIGTERM (Ctrl-C in this
 * terminal) is the expected way out and prints nothing; a non-zero code is explained — the
 * child's own log line (inherited stdio) sits right above, so this only adds the reading.
 */
export function describeStartupExit(
  exit: { code: number | null; signal: NodeJS.Signals | null },
  port: number,
  tag = '[app]'
): string | null {
  if (exit.code === 0) return null;
  if (exit.signal === 'SIGINT' || exit.signal === 'SIGTERM') return null;
  if (exit.signal !== null) return `${tag} next start was killed by ${exit.signal}.`;
  return (
    `${tag} next start exited with code ${exit.code ?? '?'} — read its log above. If it says EADDRINUSE, ` +
    `another server holds port ${port}: find it with lsof -ti :${port} (never kill a process you did not start).`
  );
}
