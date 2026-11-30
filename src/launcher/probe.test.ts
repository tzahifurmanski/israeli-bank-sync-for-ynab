import {
  classifyProbeError,
  classifyPort,
  describeBlockedPort,
  describeProbeWarning,
  describeStartupExit,
  readStatusBody,
  type ProbeOutcome,
} from './probe.js';

// Shapes MEASURED on Node 26 (plan Task 2 Step 0): undici rejects a refused connect with
// `TypeError: fetch failed` whose `cause` is an `AggregateError` (localhost resolves to both
// `::1` and `127.0.0.1`, so both connect attempts are wrapped) that ALSO carries `.code`
// 'ECONNREFUSED' directly; an `AbortSignal.timeout` rejects with a DOMException named
// 'TimeoutError'.
const refused = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(
      new AggregateError(
        [
          Object.assign(new Error('connect ECONNREFUSED ::1:3141'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3141'), { code: 'ECONNREFUSED' }),
        ],
        'fetch failed'
      ),
      { code: 'ECONNREFUSED' }
    ),
  });
const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
const PORT = 3141;
const OPTS = { port: PORT, timeoutMs: 3000 };

describe('classifyProbeError', () => {
  it('a TimeoutError is a timeout (a listener accepted and never answered)', () => {
    expect(classifyProbeError(timedOut())).toEqual({ failure: 'timeout', detail: 'TimeoutError' });
  });
  it('fetch failed with cause ECONNREFUSED is refused (nothing listens)', () => {
    expect(classifyProbeError(refused())).toEqual({ failure: 'refused', detail: 'ECONNREFUSED' });
  });
  it('fetch failed with another cause code is other, naming the code', () => {
    const e = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND localhost'), { code: 'ENOTFOUND' }),
    });
    expect(classifyProbeError(e)).toEqual({ failure: 'other', detail: 'ENOTFOUND' });
  });
  it('a plain Error is other, naming it', () => {
    expect(classifyProbeError(new Error('boom'))).toEqual({
      failure: 'other',
      detail: 'Error: boom',
    });
  });
  it('a non-Error rejection is other', () => {
    expect(classifyProbeError('boom')).toEqual({ failure: 'other', detail: 'boom' });
  });
  it('an AbortError falls through to other (the launcher never aborts manually)', () => {
    const e = new DOMException('This operation was aborted', 'AbortError');
    expect(classifyProbeError(e)).toEqual({
      failure: 'other',
      detail: 'AbortError: This operation was aborted',
    });
  });
});

describe('classifyPort', () => {
  it('a reachable port whose body carries a string status is this app', () => {
    expect(classifyPort({ reachable: true, body: { status: 'ready' } })).toEqual({
      kind: 'this-app',
      status: 'ready',
    });
  });
  it.each([[{}], [null], ['<html>'], [{ status: 7 }], [undefined]])(
    // `undefined` is `res.json().catch(() => undefined)` — exactly what a reachable
    // non-JSON listener yields.
    'a reachable port with body %p is a foreign listener',
    (body) => {
      expect(classifyPort({ reachable: true, body })).toEqual({ kind: 'foreign' });
    }
  );
  it('a timeout is a slow listener — the port is TAKEN', () => {
    expect(classifyPort({ reachable: false, failure: 'timeout', detail: 'TimeoutError' })).toEqual({
      kind: 'slow',
    });
  });
  it('a refused connect is a free port', () => {
    expect(classifyPort({ reachable: false, failure: 'refused', detail: 'ECONNREFUSED' })).toEqual({
      kind: 'free',
    });
  });
  it('any other failure is unknown and keeps the detail', () => {
    expect(classifyPort({ reachable: false, failure: 'other', detail: 'ENOTFOUND' })).toEqual({
      kind: 'unknown',
      detail: 'ENOTFOUND',
    });
  });
  it('carries the sanitized status through — the port on :3141 is unauthenticated', () => {
    expect(classifyPort({ reachable: true, body: { status: 'ready\x1b[0m' } })).toEqual({
      kind: 'this-app',
      status: 'ready[0m',
    });
  });
});

describe('readStatusBody', () => {
  it('reads both fields when present as strings', () => {
    expect(readStatusBody({ status: 'ready', errorMessage: 'x' })).toEqual({
      status: 'ready',
      errorMessage: 'x',
    });
  });
  it('a normal body is unchanged', () => {
    expect(readStatusBody({ status: 'ready', errorMessage: 'op read failed' })).toEqual({
      status: 'ready',
      errorMessage: 'op read failed',
    });
  });
  it.each([[undefined], [null], ['text'], [{ status: 7 }]])(
    '%p is both fields undefined',
    (body) => {
      expect(readStatusBody(body)).toEqual({ status: undefined, errorMessage: undefined });
    }
  );
  it('strips control bytes — including ESC, the introducer for every ANSI/OSC sequence — and newlines/tabs', () => {
    // The literal `[31m`/`]0;pwned` text that survives is harmless once its ESC
    // introducer is gone; the port is unauthenticated so this reaches a real terminal.
    expect(
      readStatusBody({ status: 'ready\x1b[31m\x1b]0;pwned', errorMessage: 'a\nb\tc' })
    ).toEqual({ status: 'ready[31m]0;pwned', errorMessage: 'abc' });
  });
  it('caps length at 200 chars, appending an ellipsis', () => {
    const result = readStatusBody({ status: 'x'.repeat(500) });
    expect(result.status).toHaveLength(201);
    expect(result.status?.endsWith('…')).toBe(true);
  });
});

describe('describeBlockedPort', () => {
  it('names the foreign listener and the lsof hint', () => {
    const msg = describeBlockedPort({ kind: 'foreign' }, OPTS);
    expect(msg).toContain('not this app');
    expect(msg).toContain(`lsof -ti :${PORT}`);
  });
  it('explains a slow listener: taken, probably still starting, with the lsof hint', () => {
    const msg = describeBlockedPort({ kind: 'slow' }, OPTS);
    expect(msg).toContain('3 s');
    expect(msg).toContain('1Password');
    expect(msg).toContain(`lsof -ti :${PORT}`);
  });
  it.each([
    [{ kind: 'free' } as const],
    [{ kind: 'unknown', detail: 'x' } as const],
    [{ kind: 'this-app', status: 'ready' } as const],
  ])('is null for %p (the launcher proceeds or attaches)', (state) => {
    expect(describeBlockedPort(state, OPTS)).toBeNull();
  });
});

describe('describeProbeWarning', () => {
  it('warns with the detail for an unknown probe failure', () => {
    const msg = describeProbeWarning({ kind: 'unknown', detail: 'ENOTFOUND' }, PORT);
    expect(msg).toContain('ENOTFOUND');
    expect(msg).toContain(String(PORT));
  });
  it.each([
    [{ kind: 'free' } as const],
    [{ kind: 'slow' } as const],
    [{ kind: 'foreign' } as const],
  ])('is null for %p', (state) => {
    expect(describeProbeWarning(state, PORT)).toBeNull();
  });
});

describe('describeStartupExit', () => {
  it('a clean exit prints nothing', () => {
    expect(describeStartupExit({ code: 0, signal: null }, PORT)).toBeNull();
  });
  it.each(['SIGINT', 'SIGTERM'] as const)('an exit on forwarded %s prints nothing', (signal) => {
    expect(describeStartupExit({ code: null, signal }, PORT)).toBeNull();
  });
  it('a non-zero exit points at the log and the EADDRINUSE/lsof hint', () => {
    const msg = describeStartupExit({ code: 1, signal: null }, PORT);
    expect(msg).toContain('exited with code 1');
    expect(msg).toContain('EADDRINUSE');
    expect(msg).toContain(`lsof -ti :${PORT}`);
  });
  it('an unexpected signal is named', () => {
    expect(describeStartupExit({ code: null, signal: 'SIGKILL' }, PORT)).toContain('SIGKILL');
  });
  it('code and signal both null (Node can report both) points at code ?', () => {
    expect(describeStartupExit({ code: null, signal: null }, PORT)).toContain('exited with code ?');
  });
});

// A slow listener must never be mistaken for a free port — that is the whole finding
// (a second `npm run app` during the first one's 1Password prompt ran straight into EADDRINUSE).
it('a timeout is never classified as free', () => {
  const outcome: ProbeOutcome = { reachable: false, failure: 'timeout', detail: 'TimeoutError' };
  expect(classifyPort(outcome).kind).not.toBe('free');
});
