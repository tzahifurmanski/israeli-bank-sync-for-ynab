import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ONE_ZERO_CLIENT_PEM_ENV } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';
import { oneZeroMtlsFetch } from './onezero-mtls-fetch.js';
import {
  describeOneZeroResponse,
  describeOneZeroToken,
  getOneZeroIdToken,
  isOneZeroIdToken,
  oneZeroIdTokenIssuedAt,
  ONEZERO_DEFAULT_FETCH,
  ONEZERO_IDENTITY_URL,
  OneZeroOtpError,
  requestOneZeroOtp,
  verifyOneZeroOtp,
  type FetchLike,
} from './onezero-otp.js';
import { oneZeroJwt } from './test-support/index.js';

interface RecordedCall {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string };
}

interface FakeResponse {
  ok: boolean;
  status: number;
  /** Parsed body returned by json(); non-ok responses must never have json() called. */
  json?: unknown;
  /** When set, json() rejects with an Error carrying this message (a V8-style parse error). */
  jsonRejects?: string;
}

/** Fake fetchImpl that records every call and replays canned responses in order. */
function makeFetch(responses: FakeResponse[]): { calls: RecordedCall[]; fetchImpl: FetchLike } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({ url, init });
    const response = responses[calls.length - 1];
    if (!response) {
      throw new Error(`unexpected fetch call #${calls.length} to ${url}`);
    }
    return Promise.resolve({
      ok: response.ok,
      status: response.status,
      json: () => {
        if (!response.ok) {
          throw new Error('response body must not be read on a non-ok response');
        }
        if (response.jsonRejects !== undefined) {
          return Promise.reject(new SyntaxError(response.jsonRejects));
        }
        return Promise.resolve(response.json);
      },
    });
  };
  return { calls, fetchImpl };
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

describe('requestOneZeroOtp', () => {
  it('does devices/token then otp/prepare with exact URLs/bodies, defaulting to CALL_OTP', async () => {
    const { calls, fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { deviceToken: 'dev-tok-1' } } },
      { ok: true, status: 200, json: { resultData: { otpContext: 'ctx-abc' } } },
    ]);

    const result = await requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl });

    expect(result).toEqual({ otpContext: 'ctx-abc' });
    expect(calls).toHaveLength(2);

    expect(calls[0]?.url).toBe(`${ONEZERO_IDENTITY_URL}/devices/token`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual(JSON_HEADERS);
    expect(JSON.parse(calls[0]?.init.body ?? '')).toEqual({ extClientId: 'mobile', os: 'Android' });

    expect(calls[1]?.url).toBe(`${ONEZERO_IDENTITY_URL}/otp/prepare`);
    expect(calls[1]?.init.method).toBe('POST');
    expect(calls[1]?.init.headers).toEqual(JSON_HEADERS);
    // The prepare body carries the deviceToken from call 1 + the caller's factorValue.
    expect(JSON.parse(calls[1]?.init.body ?? '')).toEqual({
      factorValue: '+972501234567',
      deviceToken: 'dev-tok-1',
      otpChannel: 'CALL_OTP',
    });
  });

  it('passes an explicit channel through (EMAIL_OTP with an email factorValue)', async () => {
    const { calls, fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { deviceToken: 'dev-tok-2' } } },
      { ok: true, status: 200, json: { resultData: { otpContext: 'ctx-email' } } },
    ]);

    const result = await requestOneZeroOtp({
      factorValue: 'user@example.com',
      channel: 'EMAIL_OTP',
      fetchImpl,
    });

    expect(result).toEqual({ otpContext: 'ctx-email' });
    expect(JSON.parse(calls[1]?.init.body ?? '')).toEqual({
      factorValue: 'user@example.com',
      deviceToken: 'dev-tok-2',
      otpChannel: 'EMAIL_OTP',
    });
  });

  it('non-ok otp/prepare throws http-kind with path + status only — no body text, no factorValue', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { deviceToken: 'dev-tok-3' } } },
      // A body echoing the factorValue — must never appear in the error.
      { ok: false, status: 403, json: { error: 'blocked for +972501234567 secret-echo' } },
    ]);

    let thrown: OneZeroOtpError | undefined;
    try {
      await requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl });
    } catch (err) {
      thrown = err as OneZeroOtpError;
    }

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown?.kind).toBe('http');
    expect(thrown?.status).toBe(403);
    expect(thrown?.path).toBe('/otp/prepare');
    expect(thrown?.message).toBe('POST /otp/prepare failed: 403');
    expect(thrown?.message).not.toContain('+972501234567');
    expect(thrown?.message).not.toContain('secret-echo');
  });

  it('non-ok devices/token throws with path + status and skips otp/prepare', async () => {
    const { calls, fetchImpl } = makeFetch([{ ok: false, status: 500 }]);

    await expect(requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl })).rejects.toThrow(
      'POST /devices/token failed: 500'
    );
    expect(calls).toHaveLength(1);
  });

  it('ok response with a non-JSON body throws invalid-json-kind without the parse snippet', async () => {
    const { fetchImpl } = makeFetch([
      {
        ok: true,
        status: 200,
        // V8's real message shape: it embeds a snippet of the offending body.
        jsonRejects: `Unexpected token 'o', "token=SECRE"... is not valid JSON`,
      },
    ]);

    let thrown: OneZeroOtpError | undefined;
    try {
      await requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl });
    } catch (err) {
      thrown = err as OneZeroOtpError;
    }

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown?.kind).toBe('invalid-json');
    expect(thrown?.status).toBe(200);
    expect(thrown?.message).toBe('POST /devices/token returned invalid JSON');
    expect(thrown?.message).not.toContain('token=SECRE');
    expect(thrown?.message).not.toContain('Unexpected token');
  });

  it('ok response missing resultData.deviceToken throws shape-kind naming the field, leaking no values', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { unexpected: 'leaky-value' } } },
    ]);

    let thrown: OneZeroOtpError | undefined;
    try {
      await requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl });
    } catch (err) {
      thrown = err as OneZeroOtpError;
    }

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown?.kind).toBe('shape');
    expect(thrown?.status).toBeUndefined();
    expect(thrown?.message).toBe(
      'POST /devices/token response missing or empty resultData.deviceToken'
    );
    expect(thrown?.message).not.toContain('leaky-value');
    expect(thrown?.message).not.toContain('+972501234567');
  });

  it('ok response missing resultData entirely throws naming the field', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { deviceToken: 'dev-tok-4' } } },
      { ok: true, status: 200, json: { somethingElse: true } },
    ]);

    await expect(requestOneZeroOtp({ factorValue: '+972501234567', fetchImpl })).rejects.toThrow(
      'POST /otp/prepare response missing or empty resultData.otpContext'
    );
  });
});

describe('verifyOneZeroOtp', () => {
  it('does otp/verify with the exact URL/body and returns the long-term token', async () => {
    const { calls, fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { otpToken: 'long-term-token' } } },
    ]);

    const result = await verifyOneZeroOtp({ otpContext: 'ctx-abc', otpCode: '123456', fetchImpl });

    expect(result).toEqual({ otpToken: 'long-term-token' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${ONEZERO_IDENTITY_URL}/otp/verify`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual(JSON_HEADERS);
    expect(JSON.parse(calls[0]?.init.body ?? '')).toEqual({
      otpContext: 'ctx-abc',
      otpCode: '123456',
    });
  });

  it('non-ok otp/verify throws http-kind with path + status only — no body text, no otpContext', async () => {
    const { fetchImpl } = makeFetch([
      { ok: false, status: 401, json: { error: 'bad code for ctx-abc' } },
    ]);

    let thrown: OneZeroOtpError | undefined;
    try {
      await verifyOneZeroOtp({ otpContext: 'ctx-abc', otpCode: '123456', fetchImpl });
    } catch (err) {
      thrown = err as OneZeroOtpError;
    }

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown?.kind).toBe('http');
    expect(thrown?.status).toBe(401);
    expect(thrown?.path).toBe('/otp/verify');
    expect(thrown?.message).toBe('POST /otp/verify failed: 401');
    expect(thrown?.message).not.toContain('ctx-abc');
    expect(thrown?.message).not.toContain('bad code');
  });

  it('ok response with an empty resultData.otpToken throws shape-kind, leaking no values', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { otpToken: '' } } },
    ]);

    let thrown: OneZeroOtpError | undefined;
    try {
      await verifyOneZeroOtp({ otpContext: 'ctx-abc', otpCode: '123456', fetchImpl });
    } catch (err) {
      thrown = err as OneZeroOtpError;
    }

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown?.kind).toBe('shape');
    expect(thrown?.status).toBeUndefined();
    expect(thrown?.message).toBe('POST /otp/verify response missing or empty resultData.otpToken');
    expect(thrown?.message).not.toContain('ctx-abc');
  });
});

describe('default fetchImpl', () => {
  it('is the mTLS adapter — plain fetch gets a Cloudflare 403 without the app certificate', () => {
    expect(ONEZERO_DEFAULT_FETCH).toBe(oneZeroMtlsFetch);
  });
});

describe('describeOneZeroResponse (probe, value-free)', () => {
  it('a success lists resultData KEY names only, never values', () => {
    const d = describeOneZeroResponse(200, {
      resultData: { otpSmsToken: 'SECRET-ROTATED', idToken: 'SECRET-ID-TOKEN' },
    });
    expect(d).toEqual({ status: 200, ok: true, resultKeys: ['idToken', 'otpSmsToken'] });
    expect(JSON.stringify(d)).not.toContain('SECRET');
  });

  it('an errorResponse reports its code-like type and key names, not its message', () => {
    const d = describeOneZeroResponse(200, {
      errorResponse: { type: 'ErrorInvalidToken', message: 'token SECRET-X is invalid' },
    });
    expect(d).toEqual({
      status: 200,
      ok: false,
      errorType: 'ErrorInvalidToken',
      errorKeys: ['message', 'type'],
      resultKeys: [],
    });
    expect(JSON.stringify(d)).not.toContain('SECRET');
  });

  it('a type that is not code-shaped is withheld (it could carry a value)', () => {
    const d = describeOneZeroResponse(400, { errorResponse: { type: 'bad token SECRET-1234' } });
    expect(d.errorType).toBe('<non-code type withheld>');
    expect(d.ok).toBe(false);
  });

  it('a key name that is not code-shaped is withheld too (a key could carry a value)', () => {
    const d = describeOneZeroResponse(200, {
      resultData: { idToken: 'x', 'eyJ SECRET token': 'y' },
      errorResponse: { type: 'ErrorX', 'bad key SECRET': 1 },
    });
    expect(d.resultKeys).toEqual(['<non-code key withheld>', 'idToken']);
    expect(d.errorKeys).toEqual(['<non-code key withheld>', 'type']);
    expect(JSON.stringify(d)).not.toContain('SECRET');
  });

  it('a non-object body (or no resultData) is not ok and lists nothing', () => {
    expect(describeOneZeroResponse(200, 'text')).toEqual({
      status: 200,
      ok: false,
      resultKeys: [],
    });
    expect(describeOneZeroResponse(500, null)).toEqual({ status: 500, ok: false, resultKeys: [] });
  });
});

describe('getOneZeroIdToken (the long-lived token, upstream #1177/#1209)', () => {
  const ID_TOKEN = oneZeroJwt({ userId: 'user-SECRET-1' });
  const CREDS = { otpToken: 'otp-tok-1', email: 'owner@example.com', password: 'pw-1' };
  const exchange = (fetchImpl: FetchLike) =>
    getOneZeroIdToken({ ...CREDS, fetchImpl }).catch((err: unknown) => err as OneZeroOtpError);

  it('posts /getIdToken with the library login body and returns the idToken', async () => {
    const { calls, fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { idToken: ID_TOKEN, userId: 'u' } } },
    ]);

    const result = await getOneZeroIdToken({ ...CREDS, fetchImpl });

    expect(result).toEqual({ idToken: ID_TOKEN });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${ONEZERO_IDENTITY_URL}/getIdToken`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual(JSON_HEADERS);
    // Byte-for-byte the body one-zero.js login() sends (pinCode empty).
    expect(JSON.parse(calls[0]?.init.body ?? '')).toEqual({
      otpSmsToken: 'otp-tok-1',
      email: 'owner@example.com',
      pass: 'pw-1',
      pinCode: '',
    });
  });

  it('non-ok /getIdToken throws http-kind with path + status only', async () => {
    const { fetchImpl } = makeFetch([{ ok: false, status: 500, json: { echo: 'pw-1' } }]);

    const thrown = await exchange(fetchImpl);

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown).toMatchObject({ kind: 'http', status: 500, path: '/getIdToken' });
    expect((thrown as Error).message).toBe('POST /getIdToken failed: 500');
  });

  it('an errorResponse (no resultData) throws shape-kind naming its code-like type, no values', async () => {
    const { fetchImpl } = makeFetch([
      {
        ok: true,
        status: 200,
        json: { errorResponse: { type: 'ErrorInvalidToken', message: 'otp-tok-1 is spent' } },
      },
    ]);

    const thrown = await exchange(fetchImpl);

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown).toMatchObject({ kind: 'shape', path: '/getIdToken' });
    expect((thrown as Error).message).toBe(
      'POST /getIdToken response missing or empty resultData.idToken (errorResponse.type ErrorInvalidToken)'
    );
    expect((thrown as Error).message).not.toContain('otp-tok-1');
  });

  it('a non-code errorResponse type stays out of the message (it could carry a value)', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { errorResponse: { type: 'token otp-tok-1 bad' } } },
    ]);

    const thrown = await exchange(fetchImpl);

    expect((thrown as Error).message).toBe(
      'POST /getIdToken response missing or empty resultData.idToken'
    );
  });

  it('a token that is not an idToken JWT is refused: storing it would not be reusable', async () => {
    const { fetchImpl } = makeFetch([
      { ok: true, status: 200, json: { resultData: { idToken: oneZeroJwt({ tokenType: 'x' }) } } },
    ]);

    const thrown = await exchange(fetchImpl);

    expect(thrown).toBeInstanceOf(OneZeroOtpError);
    expect(thrown).toMatchObject({ kind: 'shape', path: '/getIdToken' });
    expect((thrown as Error).message).toBe(
      'POST /getIdToken returned a resultData.idToken that is not a OneZero idToken JWT'
    );
  });
});

describe('isOneZeroIdToken (the same test patch hunk 4 makes in login())', () => {
  it('a JWT whose payload says tokenType idToken is one', () => {
    expect(isOneZeroIdToken(oneZeroJwt())).toBe(true);
  });

  it('a JWT of another type is not (a legacy single-use OTP token stays single-use)', () => {
    expect(isOneZeroIdToken(oneZeroJwt({ tokenType: 'otpToken' }))).toBe(false);
    expect(isOneZeroIdToken(oneZeroJwt({ tokenType: undefined }))).toBe(false);
  });

  it('an opaque, empty, missing or malformed token is not, and nothing throws', () => {
    expect(isOneZeroIdToken('opaque-otp-token')).toBe(false);
    expect(isOneZeroIdToken('')).toBe(false);
    expect(isOneZeroIdToken(undefined)).toBe(false);
    expect(isOneZeroIdToken('a.%%%.c')).toBe(false);
    const notObject = Buffer.from('"idToken"').toString('base64url');
    expect(isOneZeroIdToken(`h.${notObject}.s`)).toBe(false);
    const array = Buffer.from('[{"tokenType":"idToken"}]').toString('base64url');
    expect(isOneZeroIdToken(`h.${array}.s`)).toBe(false);
  });
});

describe('oneZeroIdTokenIssuedAt', () => {
  it("returns an idToken's iat", () => {
    expect(oneZeroIdTokenIssuedAt(oneZeroJwt({ iat: 1_764_000_000 }))).toBe(1_764_000_000);
  });

  it('is undefined for any other token, and for an idToken without a numeric iat', () => {
    expect(oneZeroIdTokenIssuedAt(oneZeroJwt({ tokenType: 'otpToken' }))).toBeUndefined();
    expect(oneZeroIdTokenIssuedAt(oneZeroJwt({ iat: '1764000000' }))).toBeUndefined();
    expect(oneZeroIdTokenIssuedAt('opaque-otp-token')).toBeUndefined();
    expect(oneZeroIdTokenIssuedAt(undefined)).toBeUndefined();
  });
});

describe('describeOneZeroToken (probe, value-free)', () => {
  const NOW = Date.UTC(2026, 10, 14); // 2026-11-14

  it('a JWT reports its code-like tokenType, claim NAMES and lifetime, never a claim value', () => {
    const d = describeOneZeroToken(
      oneZeroJwt({ userId: 'user-SECRET-1', deviceId: 'dev-SECRET' }),
      NOW
    );
    expect(d).toEqual({
      jwt: true,
      tokenType: 'idToken',
      claimKeys: ['deviceId', 'exp', 'iat', 'tokenType', 'userId'],
      lifetimeDays: 3650,
      expiresInDays: 3284,
    });
    expect(JSON.stringify(d)).not.toContain('SECRET');
  });

  it('a non-code tokenType is withheld and missing times give no lifetime', () => {
    const d = describeOneZeroToken(
      oneZeroJwt({ tokenType: 'SECRET value', iat: undefined, exp: 'soon' }),
      NOW
    );
    expect(d).toEqual({
      jwt: true,
      tokenType: '<non-code type withheld>',
      claimKeys: ['exp', 'tokenType'],
    });
  });

  it('an opaque token is reported as not a JWT, with nothing else', () => {
    expect(describeOneZeroToken('opaque-SECRET', NOW)).toEqual({ jwt: false, claimKeys: [] });
  });
});

// DECISIONS #94: `isOneZeroIdToken` and patch hunk 4's private `isIdToken` are two copies of one
// rule. This runs the PATCHED library's real login() over one token table and asserts the two
// agree. Node's own require (anchored at the working directory: root tsconfig compiles src/ as
// CommonJS, so no import.meta) loads both modules, so the library's `require("../helpers/fetch")`
// sees the stub; the `/sessions/token` assertion proves it did (no real request is made).
describe('isOneZeroIdToken agrees with the patched library login()', () => {
  const requireCjs = createRequire(join(process.cwd(), 'package.json'));
  // Every identity call loads the client certificate file first (DECISIONS #119): a throwaway.
  const savedPemEnv = process.env[ONE_ZERO_CLIENT_PEM_ENV];
  let pemDir = '';
  beforeAll(() => {
    const pair = makeThrowawayClientPem();
    pemDir = mkdtempSync(join(tmpdir(), 'ibs-otp-login-'));
    const pemPath = join(pemDir, 'onezero-client.pem');
    writeFileSync(pemPath, pair.cert + pair.keyPkcs1);
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
  });
  afterAll(() => {
    if (savedPemEnv === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
    else process.env[ONE_ZERO_CLIENT_PEM_ENV] = savedPemEnv;
    rmSync(pemDir, { recursive: true, force: true });
  });
  const notAnObject = `h.${Buffer.from('"idToken"').toString('base64url')}.s`;
  it.each([
    ['an idToken JWT', oneZeroJwt()],
    ['an OTP-token JWT (the real legacy shape)', oneZeroJwt({ tokenType: 'otpToken' })],
    ['a JWT without tokenType', oneZeroJwt({ tokenType: undefined })],
    ['an opaque token', 'opaque-token'],
    ['a malformed payload', 'a.%%%.c'],
    ['a payload that is not an object', notAnObject],
  ])(
    '%s: the library skips /getIdToken exactly when isOneZeroIdToken says so',
    async (_label, token) => {
      const fetchModule = requireCjs('israeli-bank-scrapers/lib/helpers/fetch') as {
        fetchPost: (url: string) => Promise<unknown>;
      };
      const original = fetchModule.fetchPost;
      const paths: string[] = [];
      fetchModule.fetchPost = (url) => {
        paths.push(new URL(url).pathname);
        return Promise.resolve({ resultData: { idToken: oneZeroJwt({ n: 2 }), accessToken: 'a' } });
      };
      try {
        const { default: OneZero } = requireCjs('israeli-bank-scrapers/lib/scrapers/one-zero') as {
          default: new (options: object) => { login(credentials: object): Promise<unknown> };
        };
        const scraper = new OneZero({ companyId: 'oneZero', startDate: new Date() });
        await scraper.login({ email: 'e', password: 'p', otpLongTermToken: token });
      } finally {
        fetchModule.fetchPost = original;
      }
      expect(paths.at(-1)).toBe('/v1/sessions/token');
      expect(!paths.includes('/v1/getIdToken')).toBe(isOneZeroIdToken(token));
    }
  );
});
