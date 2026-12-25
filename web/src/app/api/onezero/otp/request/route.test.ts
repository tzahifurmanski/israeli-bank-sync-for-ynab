import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialsNotLoadedError } from '@credentials/types';
import { OneZeroOtpError } from '@sync/onezero-otp';
import { OneZeroClientCertError } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { canRequestCode, getFlow, __resetOtpFlowsForTests } from '@/lib/onezero-otp-flows';

const mocks = vi.hoisted(() => ({
  loadSyncAccounts: vi.fn(),
  getBankCredentialsMap: vi.fn(),
  updateBankField: vi.fn(),
  requestOneZeroOtp: vi.fn(),
  verifyOneZeroOtp: vi.fn(),
  prepareOneZeroClientCert: vi.fn(),
}));

// The certificate step reads a real file (DECISIONS #119); its own test covers that.
vi.mock('@/lib/onezero-client-cert', () => ({
  prepareOneZeroClientCert: mocks.prepareOneZeroClientCert,
}));

vi.mock('@/lib/accounts-config', () => ({ loadSyncAccounts: mocks.loadSyncAccounts }));
vi.mock('@/lib/credentials', () => ({
  getBankCredentialsMap: mocks.getBankCredentialsMap,
  updateBankField: mocks.updateBankField,
}));
// `onezero-login-source.test.ts` covers a login that changed.
vi.mock('@/lib/login-source', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/login-source')>()),
  unchangedLogin: (itemName: string) => Promise.resolve({ itemName, provider: 'oneZero' }),
}));
vi.mock('@sync/onezero-otp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sync/onezero-otp')>()),
  requestOneZeroOtp: mocks.requestOneZeroOtp,
  verifyOneZeroOtp: mocks.verifyOneZeroOtp,
}));

import { POST } from './route';

const ONEZERO_MAPPING = {
  ynabAccountId: 'acct-oz',
  ynabAccountName: 'One Zero Checking',
  provider: 'oneZero',
};

function req(body?: unknown) {
  return routeRequest('/api/onezero/otp/request', {
    method: 'POST',
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
}

beforeEach(() => {
  __resetOtpFlowsForTests();
  mocks.loadSyncAccounts.mockReset().mockResolvedValue({ ok: true, mappings: [ONEZERO_MAPPING] });
  mocks.getBankCredentialsMap
    .mockReset()
    .mockReturnValue({ OneZero: { phone: '+972500000000', otpLongTermToken: 'OLD_TOKEN' } });
  mocks.requestOneZeroOtp.mockReset().mockResolvedValue({ otpContext: 'SECRET_CTX' });
  mocks.updateBankField.mockReset();
  mocks.verifyOneZeroOtp.mockReset();
  mocks.prepareOneZeroClientCert.mockReset();
});

describe('POST /api/onezero/otp/request', () => {
  it('a certificate file that cannot be used: a readable setup message, no call, no throttle', async () => {
    const pemPath = '/home/someone/israeli-bank-sync-for-ynab/config/onezero-client.pem';
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw new OneZeroClientCertError('the file is missing', pemPath);
    });

    const res = await POST(req({}));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error:
        'OneZero is not set up on this computer: its client certificate file cannot be used ' +
        "(the file is missing). Put the OneZero app's client certificate and private key, as one " +
        `PEM file, at ${pemPath}, then try again. See docs/reference/setup-and-integrations.md, ` +
        '"OneZero client certificate". Nothing was sent to OneZero.',
    });
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
    // The user can request a code the moment the file is in place.
    expect(canRequestCode()).toBe(true);
  });

  it('runs the certificate step before the identity request', async () => {
    const order: string[] = [];
    mocks.prepareOneZeroClientCert.mockImplementation(() => order.push('certificate'));
    mocks.requestOneZeroOtp.mockImplementation(() => {
      order.push('request');
      return Promise.resolve({ otpContext: 'CTX' });
    });

    expect((await POST(req({}))).status).toBe(200);
    expect(order).toEqual(['certificate', 'request']);
  });

  it('happy path: uses the STORE phone as factorValue and returns a flowId — never the otpContext', async () => {
    const res = await POST(req({}));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.flowId).toBe('string');
    expect(JSON.stringify(body)).not.toContain('SECRET_CTX');
    expect(mocks.requestOneZeroOtp).toHaveBeenCalledWith({ factorValue: '+972500000000' });

    const flow = getFlow(body.flowId);
    expect(flow).toMatchObject({
      otpContext: 'SECRET_CTX',
      phone: '+972500000000',
      phoneFromClient: false,
    });
  });

  it('IGNORES a client-supplied phone when the store already has one (server-authoritative)', async () => {
    const res = await POST(req({ phone: '+15550001111' }));

    expect(res.status).toBe(200);
    expect(mocks.requestOneZeroOtp).toHaveBeenCalledWith({ factorValue: '+972500000000' });
    const flow = getFlow((await res.json()).flowId);
    expect(flow?.phone).toBe('+972500000000');
    expect(flow?.phoneFromClient).toBe(false);
  });

  it('uses a valid client phone when the store lacks one, marking the flow phoneFromClient', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: { otpLongTermToken: 'OLD_TOKEN' } });

    const res = await POST(req({ phone: '+15550001111' }));

    expect(res.status).toBe(200);
    expect(mocks.requestOneZeroOtp).toHaveBeenCalledWith({ factorValue: '+15550001111' });
    const flow = getFlow((await res.json()).flowId);
    expect(flow).toMatchObject({ phone: '+15550001111', phoneFromClient: true });
  });

  it('names the STORED number by its last four digits only (phoneHint), never the whole number', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: { phone: '+972501234567' } });

    const res = await POST(req({}));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.phoneHint).toBe('4567');
    expect(JSON.stringify(body)).not.toContain('972501234567');
  });

  it('gives no phoneHint when the stored value is not an E.164 number (it could be anything)', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: { phone: '1234' } });

    const res = await POST(req({}));

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('phoneHint');
  });

  it('gives no phoneHint for a number the client just typed', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: { otpLongTermToken: 'OLD_TOKEN' } });

    const res = await POST(req({ phone: '+15550001111' }));

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('phoneHint');
  });

  it('400 missingPhone when neither the store nor the body has a phone', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: {} });

    const res = await POST(req({}));

    expect(res.status).toBe(400);
    expect((await res.json()).errorKind).toBe('missingPhone');
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it('400 "Invalid JSON body" for an unparseable body when the store has no phone', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: {} });

    const res = await POST(
      routeRequest('/api/onezero/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json{{{',
      })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it.each([['null'], ['[]'], ['7']])(
    '400 (not an uncaught throw) for a JSON body that is not an object: %s',
    async (raw) => {
      mocks.getBankCredentialsMap.mockReturnValue({ OneZero: {} });

      const res = await POST(
        routeRequest('/api/onezero/otp/request', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        })
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Request body must be a JSON object' });
      expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
    }
  );

  it('ignores the body entirely when the store has a phone (even a malformed one)', async () => {
    const res = await POST(
      routeRequest('/api/onezero/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json{{{',
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.requestOneZeroOtp).toHaveBeenCalledWith({ factorValue: '+972500000000' });
  });

  it('400 for a client phone that is not E.164', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: {} });

    const res = await POST(req({ phone: '0501234567' }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.errorKind).toBeUndefined();
    expect(body.error).toMatch(/E\.164/);
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it('503 when the credential store is not ready', async () => {
    mocks.getBankCredentialsMap.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });

    const res = await POST(req({}));

    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/not loaded/i);
  });

  it('400 when no oneZero account is configured', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [{ ynabAccountId: 'a', ynabAccountName: 'Max', provider: 'max' }],
    });

    const res = await POST(req({}));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/oneZero/);
  });

  it('400 when the resolved item is missing from the loaded bundle', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({ 'Some-Other-Item': {} });

    const res = await POST(req({}));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('"OneZero"');
  });

  it('resolves a custom itemName from the mapping', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [{ ...ONEZERO_MAPPING, itemName: 'OneZero-Custom' }],
    });
    mocks.getBankCredentialsMap.mockReturnValue({ 'OneZero-Custom': { phone: '+972500000000' } });

    const res = await POST(req({}));

    expect(res.status).toBe(200);
  });

  const BLOCKED_MESSAGE =
    'OneZero refused the request and may be blocking automated access — wait a while before requesting another code. Each attempt places a phone call.';

  it.each([
    ['http 403', { kind: 'http', status: 403 }],
    ['http 429', { kind: 'http', status: 429 }],
    ['a non-JSON (HTML) response', { kind: 'invalid-json', status: 200 }],
  ] as const)(
    '502 with the fixed "blocked" sentence (no "try again", nothing from the upstream) for %s',
    async (_name, details) => {
      mocks.requestOneZeroOtp.mockRejectedValue(
        new OneZeroOtpError('POST /otp/prepare failed: SECRET_VALUE', {
          path: '/otp/prepare',
          ...details,
        })
      );

      const res = await POST(req({}));

      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body).toEqual({ error: BLOCKED_MESSAGE });
      expect(body.error).not.toMatch(/try again/i);
      expect(JSON.stringify(body)).not.toContain('SECRET_VALUE');
    }
  );

  it('502 with a FIXED "unexpected response" message for a shape failure — never the error text', async () => {
    mocks.requestOneZeroOtp.mockRejectedValue(
      new OneZeroOtpError('POST /otp/prepare response missing resultData.otpContext SECRET_VALUE', {
        path: '/otp/prepare',
        kind: 'shape',
      })
    );

    const res = await POST(req({}));

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: 'OneZero returned an unexpected response — try again' });
    expect(JSON.stringify(body)).not.toContain('SECRET_VALUE');
  });

  it('502 with the fixed http message on OneZeroOtpError', async () => {
    mocks.requestOneZeroOtp.mockRejectedValue(
      new OneZeroOtpError('POST /otp/prepare failed: 500', {
        path: '/otp/prepare',
        kind: 'http',
        status: 500,
      })
    );

    const res = await POST(req({}));

    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe(
      'OneZero could not place the verification call — try again'
    );
  });

  it('500 with a GENERIC message on an unexpected error (its text could carry values)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.requestOneZeroOtp.mockRejectedValue(new Error('boom with SECRET_VALUE'));

    const res = await POST(req({}));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('SECRET_VALUE');
    expect(body.error).toBe('OTP request failed unexpectedly');
    spy.mockRestore();
  });

  it('throttles: a second request within 30s gets 429 and NEVER calls the identity API', async () => {
    expect((await POST(req({}))).status).toBe(200);
    mocks.requestOneZeroOtp.mockClear();

    const res = await POST(req({}));

    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/wait before requesting/i);
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it('allows a new request once the 30s interval has passed', async () => {
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      expect((await POST(req({}))).status).toBe(200);
      nowSpy.mockReturnValue(base + 30_000);
      expect((await POST(req({}))).status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('a new successful request invalidates the previous flowId (single-pending policy)', async () => {
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const first = (await (await POST(req({}))).json()).flowId as string;
      nowSpy.mockReturnValue(base + 30_000);
      const second = (await (await POST(req({}))).json()).flowId as string;

      expect(getFlow(first, base + 30_000)).toBeUndefined();
      expect(getFlow(second, base + 30_000)).toBeDefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('a FAILED identity request ALSO arms the throttle (no unthrottled tight-loop retry)', async () => {
    // The throttle protects the identity API and the phone line, not just
    // successes: the route stamps the clock BEFORE awaiting the identity API,
    // so a failing request can't be retried in a tight unthrottled loop (and
    // overlapping requests can't both pass during the await window).
    mocks.requestOneZeroOtp.mockRejectedValueOnce(
      new OneZeroOtpError('POST /otp/prepare failed: 500', {
        path: '/otp/prepare',
        kind: 'http',
        status: 500,
      })
    );
    expect((await POST(req({}))).status).toBe(502);
    mocks.requestOneZeroOtp.mockClear();

    // An immediate retry is throttled and never reaches the identity API.
    const retry = await POST(req({}));
    expect(retry.status).toBe(429);
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it('rejects a cross-site POST before touching anything', async () => {
    const res = await POST(
      routeRequest('/api/onezero/otp/request', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    );

    expect(res.status).toBe(403);
    expect(mocks.loadSyncAccounts).not.toHaveBeenCalled();
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });
});

it('POST /api/onezero/otp/request logs what OneZero answered (DECISIONS #174)', async () => {
  const log = logCapture();
  await log.start();
  try {
    mocks.requestOneZeroOtp.mockRejectedValue(
      new OneZeroOtpError('POST /otp/prepare failed: 403', {
        path: '/otp/prepare',
        kind: 'http',
        status: 403,
      })
    );
    await POST(req({}));
    expect(await log.records()).toMatchObject([
      {
        event: 'route.failed',
        attrs: { status: 502 },
        error: { causes: [{ message: 'POST /otp/prepare failed: 403' }] },
      },
    ]);
  } finally {
    await log.stop();
  }
});
