import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jest } from '@jest/globals';
import type { AddressInfo, Socket } from 'node:net';
import { ANDROID_CONSCRYPT_TLS_OPTIONS } from 'israeli-bank-scrapers/lib/helpers/android-tls.js';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  ONE_ZERO_USER_AGENT,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';
import { createOneZeroMtlsFetch, type HttpsRequestLike } from './onezero-mtls-fetch.js';
import { clearRegisteredSecretValues, redact } from './redact.js';
import { classifyScraperError } from './sync-events.js';

// The certificate file the adapter loads (DECISIONS #119): a throwaway pair, never the app's.
const PAIR = makeThrowawayClientPem();
let pemDir = '';
let pemPath = '';
const savedPemEnv = process.env[ONE_ZERO_CLIENT_PEM_ENV];
beforeAll(() => {
  pemDir = mkdtempSync(join(tmpdir(), 'ibs-mtls-fetch-'));
  pemPath = join(pemDir, 'onezero-client.pem');
  writeFileSync(pemPath, PAIR.cert + PAIR.keyPkcs1);
  process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
});
afterAll(() => {
  if (savedPemEnv === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
  else process.env[ONE_ZERO_CLIENT_PEM_ENV] = savedPemEnv;
  rmSync(pemDir, { recursive: true, force: true });
});

type Outcome =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'error'; error: Error & { code?: string } };

interface Recorded {
  url: unknown;
  options: Record<string, unknown>;
  written: string | undefined;
}

/** A fake `https.request`: records the call and plays one outcome on `end()`. */
function fakeRequest(outcome: Outcome): { calls: Recorded[]; requestImpl: HttpsRequestLike } {
  const calls: Recorded[] = [];
  const requestImpl = ((url: unknown, options: Record<string, unknown>, onResponse: unknown) => {
    const req = new EventEmitter() as EventEmitter & { end(body?: string): void };
    const call: Recorded = { url, options, written: undefined };
    calls.push(call);
    req.end = (body?: string) => {
      call.written = body;
      queueMicrotask(() => {
        if (outcome.kind === 'error') {
          req.emit('error', outcome.error);
          return;
        }
        const res = new EventEmitter() as EventEmitter & { statusCode: number };
        res.statusCode = outcome.status;
        (onResponse as (r: typeof res) => void)(res);
        res.emit('data', Buffer.from(outcome.body, 'utf8'));
        res.emit('end');
      });
    };
    return req;
  }) as unknown as HttpsRequestLike;
  return { calls, requestImpl };
}

const INIT = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify({ factorValue: '+972501234567', otpChannel: 'CALL_OTP' }),
};
const URL_ = 'https://identity.tfd-bank.com/v1/otp/prepare';

describe('createOneZeroMtlsFetch', () => {
  it("presents the certificate and key from the user's PEM file", async () => {
    const { calls, requestImpl } = fakeRequest({ kind: 'response', status: 200, body: '{}' });
    await createOneZeroMtlsFetch(requestImpl)(URL_, INIT);

    expect(calls[0]?.options['cert']).toBe(PAIR.cert);
    expect(calls[0]?.options['key']).toBe(PAIR.keyPkcs1);
  });

  it('a missing certificate file rejects with its readable error and opens no request', async () => {
    const { calls, requestImpl } = fakeRequest({ kind: 'response', status: 200, body: '{}' });
    const missing = join(pemDir, 'missing.pem');
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = missing;
    try {
      const failure = await createOneZeroMtlsFetch(requestImpl)(URL_, INIT).catch(
        (e: unknown) => e
      );
      expect(failure).toMatchObject({
        name: 'OneZeroClientCertError',
        problem: 'the file is missing',
        pemPath: missing,
      });
      expect(calls).toEqual([]);
    } finally {
      process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
    }
  });

  it('registers the loaded key with redact(), whole and line by line', async () => {
    clearRegisteredSecretValues();
    const keyLine = PAIR.keyPkcs1.split('\n')[1] ?? '';
    expect(redact(`echo ${keyLine}`)).toBe(`echo ${keyLine}`);

    const { requestImpl } = fakeRequest({ kind: 'response', status: 200, body: '{}' });
    await createOneZeroMtlsFetch(requestImpl)(URL_, INIT);

    expect(keyLine.length).toBeGreaterThan(40);
    expect(redact(`echo ${keyLine}`)).toBe('echo [redacted]');
    expect(redact(PAIR.keyPkcs1)).toBe('[redacted]');
    clearRegisteredSecretValues();
  });

  // Since ~2026-10-21 Cloudflare also matches the TLS fingerprint and the app's User-Agent
  // (DECISIONS #87). The exact fingerprint is pinned by onezero-tls-fingerprint.test.ts.
  it('speaks like the OneZero Android app: its TLS profile and its User-Agent', async () => {
    const { calls, requestImpl } = fakeRequest({ kind: 'response', status: 200, body: '{}' });
    await createOneZeroMtlsFetch(requestImpl)(URL_, INIT);

    expect(calls[0]?.options).toMatchObject({
      ...ANDROID_CONSCRYPT_TLS_OPTIONS,
      headers: { 'User-Agent': ONE_ZERO_USER_AGENT },
    });
  });

  it('sends the method, headers, a byte Content-Length and the body', async () => {
    const { calls, requestImpl } = fakeRequest({ kind: 'response', status: 200, body: '{}' });
    const init = { ...INIT, body: JSON.stringify({ name: 'שלום' }) };
    await createOneZeroMtlsFetch(requestImpl)(URL_, init);

    expect(calls[0]?.url).toBe(URL_);
    expect(calls[0]?.options).toMatchObject({
      method: 'POST',
      headers: { ...INIT.headers, 'Content-Length': Buffer.byteLength(init.body) },
    });
    // Hebrew is multi-byte: the length is bytes, not characters.
    expect(Buffer.byteLength(init.body)).toBeGreaterThan(init.body.length);
    expect(calls[0]?.written).toBe(init.body);
  });

  it('a 2xx JSON answer is ok and json() parses it', async () => {
    const { requestImpl } = fakeRequest({
      kind: 'response',
      status: 200,
      body: '{"resultData":{"otpContext":"ctx"}}',
    });
    const res = await createOneZeroMtlsFetch(requestImpl)(URL_, INIT);

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ resultData: { otpContext: 'ctx' } });
  });

  it('a 403 bot-wall page is not ok, carries its status, and json() rejects', async () => {
    const { requestImpl } = fakeRequest({
      kind: 'response',
      status: 403,
      body: '<!DOCTYPE html><title>Attention Required!</title>',
    });
    const res = await createOneZeroMtlsFetch(requestImpl)(URL_, INIT);

    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    await expect(res.json()).rejects.toThrow();
  });

  it('a transport error names only the host and code — never the request body', async () => {
    const error = Object.assign(new Error(`boom ${INIT.body}`), { code: 'ECONNRESET' });
    const { requestImpl } = fakeRequest({ kind: 'error', error });
    const failure = await createOneZeroMtlsFetch(requestImpl)(URL_, INIT).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('POST to identity.tfd-bank.com failed: ECONNRESET');
    expect((failure as Error).message).not.toContain('+972501234567');
  });
});

// A stalled connection used to leave POST /api/onezero/otp/request and /verify hanging for
// ever (no timeout, no abort). REAL sockets and REAL timers: the stall only exists in the
// event loop.
describe('createOneZeroMtlsFetch — a request that never answers', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    jest.useRealTimers(); // a failing fake-timer test must not leak into the next one
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          })
      )
    );
  });

  /** A server that accepts connections and never responds; `socketClosed` resolves when its socket is torn down. */
  async function silentServer(): Promise<{ port: number; socketClosed: Promise<void> }> {
    let markClosed!: () => void;
    const socketClosed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const server = http.createServer(() => {
      /* accept the request, never answer */
    });
    server.on('connection', (socket: Socket) => socket.on('close', () => markClosed()));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as AddressInfo).port, socketClosed };
  }

  /** `https.request` pointed at the local plain-HTTP server (the adapter's own cert options are ignored). */
  const pointedAt = (port: number): HttpsRequestLike =>
    ((
      _url: unknown,
      options: http.RequestOptions,
      onResponse: (res: http.IncomingMessage) => void
    ) =>
      http.request(
        { host: '127.0.0.1', port, method: options.method, headers: options.headers },
        onResponse
      )) as unknown as HttpsRequestLike;

  it('rejects within the deadline with a network-classified error, and destroys the socket', async () => {
    const { port, socketClosed } = await silentServer();
    const began = performance.now();

    const failure = await createOneZeroMtlsFetch(pointedAt(port), { timeoutMs: 200 })(
      URL_,
      INIT
    ).catch((e: unknown) => e);
    const elapsed = performance.now() - began;

    expect(failure).toBeInstanceOf(Error);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(1500);
    const message = (failure as Error).message;
    expect(message).toBe('POST to identity.tfd-bank.com timed out after 200ms');
    expect(message).not.toContain('+972501234567');
    await socketClosed; // the connection was torn down, not left dangling
  }, 5000);

  it('the timeout message classifies as a network failure, never tokenExpired or blocked', () => {
    const message = 'POST to identity.tfd-bank.com timed out after 30000ms';

    expect(classifyScraperError('oneZero', '', message)).toBe('network');
    expect(classifyScraperError('oneZero', 'generic', message)).toBe('network');
  });

  it('defaults to a 30 s deadline', async () => {
    jest.useFakeTimers();
    try {
      const calls: string[] = [];
      const hanging = (() => {
        const req = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
        req.end = () => {};
        req.destroy = () => calls.push('destroyed');
        return req;
      }) as unknown as HttpsRequestLike;
      const outcome = createOneZeroMtlsFetch(hanging)(URL_, INIT).catch((e: unknown) => e);

      jest.advanceTimersByTime(29_999);
      expect(calls).toEqual([]);
      jest.advanceTimersByTime(1);

      expect(((await outcome) as Error).message).toContain('timed out after 30000ms');
      expect(calls).toEqual(['destroyed']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a quick answer leaves no timer behind that could destroy a finished request', async () => {
    const destroyed: string[] = [];
    const requestImpl = ((_url: unknown, _options: unknown, onResponse: unknown) => {
      const req = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
      req.destroy = () => destroyed.push('req');
      req.end = () => {
        queueMicrotask(() => {
          const res = new EventEmitter() as EventEmitter & { statusCode: number };
          res.statusCode = 200;
          (onResponse as (r: typeof res) => void)(res);
          res.emit('data', Buffer.from('{}'));
          res.emit('end');
        });
      };
      return req;
    }) as unknown as HttpsRequestLike;

    const res = await createOneZeroMtlsFetch(requestImpl, { timeoutMs: 50 })(URL_, INIT);
    await new Promise((resolve) => setTimeout(resolve, 120)); // the deadline would have passed

    expect(res.ok).toBe(true);
    expect(destroyed).toEqual([]);
  });
});

describe('createOneZeroMtlsFetch — an oversized response body', () => {
  it('stops reading and rejects once the body passes the cap, naming no body content', async () => {
    const destroyed: string[] = [];
    const requestImpl = ((_url: unknown, _options: unknown, onResponse: unknown) => {
      const req = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
      req.destroy = () => destroyed.push('req');
      req.end = () => {
        queueMicrotask(() => {
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
            destroy(): void;
          };
          res.statusCode = 200;
          res.destroy = () => destroyed.push('res');
          (onResponse as (r: typeof res) => void)(res);
          res.emit('data', Buffer.from('SECRETBODY'.repeat(30)));
          res.emit('data', Buffer.from('SECRETBODY'.repeat(30)));
          res.emit('end');
        });
      };
      return req;
    }) as unknown as HttpsRequestLike;

    const failure = await createOneZeroMtlsFetch(requestImpl, { maxResponseBytes: 400 })(
      URL_,
      INIT
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      'POST to identity.tfd-bank.com failed: response too large'
    );
    expect(destroyed).toContain('req');
  });
});
