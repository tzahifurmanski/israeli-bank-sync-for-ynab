import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CredentialsNotLoadedError } from '@credentials/types';
import { OneZeroOtpError } from '@sync/onezero-otp';
import { oneZeroJwt } from '@sync/test-support';
import { OneZeroClientCertError } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { createFlow, getFlow, FLOW_TTL_MS, __resetOtpFlowsForTests } from '@/lib/onezero-otp-flows';
import {
  oneZeroTokenState,
  __resetOneZeroTokenFreshnessForTests,
} from '@/lib/onezero-token-freshness';

const mocks = vi.hoisted(() => ({
  loadSyncAccounts: vi.fn(),
  getBankCredentialsMap: vi.fn(),
  updateBankField: vi.fn(),
  requestOneZeroOtp: vi.fn(),
  verifyOneZeroOtp: vi.fn(),
  getOneZeroIdToken: vi.fn(),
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
  getOneZeroIdToken: mocks.getOneZeroIdToken,
}));

import { POST } from './route';

/** The long-lived token `/getIdToken` returns for the verified code (DECISIONS #94). */
const ID_TOKEN = oneZeroJwt({ userId: 'SECRET_USER' });

function req(body: unknown) {
  return routeRequest('/api/onezero/otp/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function storedFlow(over: Partial<Parameters<typeof createFlow>[0]> = {}, nowMs?: number): string {
  return createFlow(
    {
      login: { itemName: 'OneZero', provider: 'oneZero' },
      otpContext: 'SECRET_CTX',
      phone: '+972500000000',
      phoneFromClient: false,
      ...over,
    },
    nowMs
  );
}

beforeEach(() => {
  __resetOtpFlowsForTests();
  __resetOneZeroTokenFreshnessForTests();
  mocks.loadSyncAccounts.mockReset().mockResolvedValue({
    ok: true,
    mappings: [
      { ynabAccountId: 'acct-oz', ynabAccountName: 'One Zero Checking', provider: 'oneZero' },
    ],
  });
  mocks.getBankCredentialsMap.mockReset().mockReturnValue({
    OneZero: {
      phone: '+972500000000',
      email: 'owner@example.com',
      password: 'SECRET_PW',
      otpLongTermToken: 'OLD_TOKEN',
    },
  });
  mocks.verifyOneZeroOtp.mockReset().mockResolvedValue({ otpToken: 'NEW_SECRET_TOKEN' });
  mocks.getOneZeroIdToken.mockReset().mockResolvedValue({ idToken: ID_TOKEN });
  mocks.updateBankField.mockReset().mockReturnValue({ persisted: true });
  mocks.requestOneZeroOtp.mockReset();
  mocks.prepareOneZeroClientCert.mockReset();
});

describe('POST /api/onezero/otp/verify', () => {
  it('a certificate file that cannot be used: a readable setup message, the code unspent, the flow kept', async () => {
    const flowId = storedFlow();
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw new OneZeroClientCertError(
        'its private key does not belong to its certificate',
        '/x.pem'
      );
    });

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe(
      'OneZero is not set up on this computer: its client certificate file cannot be used ' +
        "(its private key does not belong to its certificate). Put the OneZero app's client " +
        'certificate and private key, as one PEM file, at /x.pem, then try again. See ' +
        'docs/reference/setup-and-integrations.md, "OneZero client certificate". Nothing was ' +
        'sent to OneZero.'
    );
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    expect(mocks.updateBankField).not.toHaveBeenCalled();
    expect(getFlow(flowId)).toBeDefined();
  });

  it('happy path: verifies, exchanges the code for the idToken and saves THAT, deletes the flow — no token in the response', async () => {
    const flowId = storedFlow();

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, persisted: true, reusable: true });
    for (const secret of ['NEW_SECRET_TOKEN', ID_TOKEN, 'SECRET_CTX', 'SECRET_PW']) {
      expect(JSON.stringify(body)).not.toContain(secret);
    }

    expect(mocks.verifyOneZeroOtp).toHaveBeenCalledWith({
      otpContext: 'SECRET_CTX',
      otpCode: '123456',
    });
    expect(mocks.getOneZeroIdToken).toHaveBeenCalledWith({
      otpToken: 'NEW_SECRET_TOKEN',
      email: 'owner@example.com',
      password: 'SECRET_PW',
    });
    expect(mocks.updateBankField).toHaveBeenCalledTimes(1);
    expect(mocks.updateBankField).toHaveBeenCalledWith('OneZero', 'otpLongTermToken', ID_TOKEN);

    // Flow consumed: a second verify reports flowExpired.
    const second = await POST(req({ flowId, otpCode: '123456' }));
    expect(second.status).toBe(400);
    expect((await second.json()).errorKind).toBe('flowExpired');
  });

  it('a phoneFromClient flow also persists the phone (only after the code checked out)', async () => {
    const flowId = storedFlow({ phone: '+15550001111', phoneFromClient: true });

    const res = await POST(req({ flowId, otpCode: '1234' }));

    expect(res.status).toBe(200);
    expect(mocks.updateBankField).toHaveBeenCalledTimes(2);
    expect(mocks.updateBankField).toHaveBeenNthCalledWith(
      1,
      'OneZero',
      'otpLongTermToken',
      ID_TOKEN
    );
    expect(mocks.updateBankField).toHaveBeenNthCalledWith(2, 'OneZero', 'phone', '+15550001111');
  });

  it('phoneFromClient persisted is LAST-write-wins: failed token write + successful phone write → persisted:true (one save writes both fields)', async () => {
    const flowId = storedFlow({ phone: '+15550001111', phoneFromClient: true });
    mocks.updateBankField
      .mockReturnValueOnce({ persisted: false, error: 'transient op failure' }) // token write
      .mockReturnValueOnce({ persisted: true }); // phone write — persists the whole bundle, token included

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(await res.json()).toEqual({ ok: true, persisted: true, reusable: true });
  });

  it('phoneFromClient persisted is LAST-write-wins: successful token write + failed phone write → persisted:false', async () => {
    const flowId = storedFlow({ phone: '+15550001111', phoneFromClient: true });
    mocks.updateBankField
      .mockReturnValueOnce({ persisted: true })
      .mockReturnValueOnce({ persisted: false, error: 'op write failed' });

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(await res.json()).toEqual({ ok: true, persisted: false, reusable: true });
  });

  it('caps verify attempts: after 5 bad codes the flow dies — a 6th attempt gets flowExpired even with the right code', async () => {
    const flowId = storedFlow();
    mocks.verifyOneZeroOtp.mockRejectedValue(
      new OneZeroOtpError('POST /otp/verify failed: 400', {
        path: '/otp/verify',
        kind: 'http',
        status: 400,
      })
    );

    for (let i = 0; i < 5; i++) {
      const res = await POST(req({ flowId, otpCode: '000000' }));
      expect(res.status).toBe(400);
      expect((await res.json()).errorKind).toBe('badCode');
    }
    expect(getFlow(flowId)).toBeUndefined();
    expect(mocks.verifyOneZeroOtp).toHaveBeenCalledTimes(5);

    // Correct code now — too late: the flow is gone, no identity call is made.
    mocks.verifyOneZeroOtp.mockReset().mockResolvedValue({ otpToken: 'NEW_SECRET_TOKEN' });
    const sixth = await POST(req({ flowId, otpCode: '123456' }));
    expect(sixth.status).toBe(400);
    expect((await sixth.json()).errorKind).toBe('flowExpired');
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    expect(mocks.updateBankField).not.toHaveBeenCalled();
  });

  it('badCode (identity-API 4xx) → 400 + the flow is KEPT, so re-typing the code works', async () => {
    const flowId = storedFlow();
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(
      new OneZeroOtpError('POST /otp/verify failed: 400', {
        path: '/otp/verify',
        kind: 'http',
        status: 400,
      })
    );

    const first = await POST(req({ flowId, otpCode: '000000' }));
    expect(first.status).toBe(400);
    expect((await first.json()).errorKind).toBe('badCode');
    expect(getFlow(flowId)).toBeDefined();
    expect(mocks.updateBankField).not.toHaveBeenCalled();

    // The mock now resolves again (mockRejectedValueOnce) — the SAME flow verifies.
    const second = await POST(req({ flowId, otpCode: '123456' }));
    expect(second.status).toBe(200);
    expect((await second.json()).ok).toBe(true);
  });

  it('identity-API 5xx → 502 with the value-free message, flow kept', async () => {
    const flowId = storedFlow();
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(
      new OneZeroOtpError('POST /otp/verify failed: 503', {
        path: '/otp/verify',
        kind: 'http',
        status: 503,
      })
    );

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe(
      'OneZero could not verify the code right now — try again'
    );
    expect(getFlow(flowId)).toBeDefined();
  });

  it('a malformed identity response → 502 with a FIXED message, never the error text; flow kept', async () => {
    const flowId = storedFlow();
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(
      new OneZeroOtpError('POST /otp/verify response missing or empty resultData.token SECRET', {
        path: '/otp/verify',
        kind: 'shape',
      })
    );

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: 'OneZero returned an unexpected response — try again' });
    expect(JSON.stringify(body)).not.toContain('SECRET');
    expect(getFlow(flowId)).toBeDefined();
  });

  it('unexpected (non-OneZeroOtpError) failure → 500 generic message, flow kept', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const flowId = storedFlow();
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(new Error('boom with SECRET_VALUE'));

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('SECRET_VALUE');
    expect(body.error).toBe('OTP verification failed unexpectedly');
    expect(getFlow(flowId)).toBeDefined();
    spy.mockRestore();
  });

  it('unknown flowId → 400 flowExpired', async () => {
    const res = await POST(req({ flowId: 'nope', otpCode: '123456' }));

    expect(res.status).toBe(400);
    expect((await res.json()).errorKind).toBe('flowExpired');
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
  });

  it('TTL-expired flow → 400 flowExpired', async () => {
    const flowId = storedFlow({}, Date.now() - FLOW_TTL_MS - 1000);

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(400);
    expect((await res.json()).errorKind).toBe('flowExpired');
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
  });

  it('a saved idToken marks nothing: it is reusable by its type, not by a one-sync mark', async () => {
    await POST(req({ flowId: storedFlow(), otpCode: '123456' }));

    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('spent');
    expect(oneZeroTokenState('OneZero', ID_TOKEN)).toBe('reusable');
  });

  // The exchange failing must not cost a second phone call when the OTP token may still be
  // unspent: it is saved exactly as before #94, good for one sync.
  it('a failed exchange saves the single-use OTP token instead, marks it unused and says it is not reusable', async () => {
    const error = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.getOneZeroIdToken.mockRejectedValueOnce(
      new OneZeroOtpError('POST /getIdToken failed: 503', {
        path: '/getIdToken',
        kind: 'http',
        status: 503,
      })
    );
    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('spent');

    const res = await POST(req({ flowId: storedFlow(), otpCode: '123456' }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, persisted: true, reusable: false });
    expect(mocks.updateBankField).toHaveBeenCalledWith(
      'OneZero',
      'otpLongTermToken',
      'NEW_SECRET_TOKEN'
    );
    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('fresh');
    const logged = error.mock.calls.flat().join(' ');
    expect(logged).toContain('POST /getIdToken failed: 503');
    expect(logged).not.toContain('NEW_SECRET_TOKEN');
  });

  it('an item without email or password skips the exchange and saves the one-sync token', async () => {
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { phone: '+972500000000', otpLongTermToken: 'OLD_TOKEN' },
    });

    const res = await POST(req({ flowId: storedFlow(), otpCode: '123456' }));

    expect(await res.json()).toEqual({ ok: true, persisted: true, reusable: false });
    expect(mocks.getOneZeroIdToken).not.toHaveBeenCalled();
    expect(mocks.updateBankField).toHaveBeenCalledWith(
      'OneZero',
      'otpLongTermToken',
      'NEW_SECRET_TOKEN'
    );
  });

  it('a one-sync token kept only in memory (1Password save pending) is still unused — the sync reads memory', async () => {
    mocks.getOneZeroIdToken.mockRejectedValueOnce(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.updateBankField.mockReturnValue({ persisted: false, error: 'op write failed' });

    await POST(req({ flowId: storedFlow(), otpCode: '123456' }));

    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('fresh');
  });

  it('nothing is marked unused when the code is rejected or the token could not be stored', async () => {
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(
      new OneZeroOtpError('POST /otp/verify failed: 400', {
        path: '/otp/verify',
        kind: 'http',
        status: 400,
      })
    );
    await POST(req({ flowId: storedFlow(), otpCode: '123456' }));
    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('spent');
    expect(mocks.getOneZeroIdToken).not.toHaveBeenCalled(); // a rejected code is never exchanged

    mocks.getOneZeroIdToken.mockRejectedValueOnce(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.updateBankField.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });
    await POST(req({ flowId: storedFlow(), otpCode: '123456' }));
    expect(oneZeroTokenState('OneZero', 'NEW_SECRET_TOKEN')).toBe('spent');
  });

  it('persist failure (updateBankField persisted:false) → still ok, persisted:false', async () => {
    const flowId = storedFlow();
    mocks.updateBankField.mockReturnValue({ persisted: false, error: 'op write failed' });

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, persisted: false, reusable: true });
  });

  it('updateBankField THROWS after a successful verify (store changed mid-flight) → 503 clean message, flow deleted, no token in response', async () => {
    const flowId = storedFlow();
    mocks.updateBankField.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('NEW_SECRET_TOKEN');
    expect(JSON.stringify(body)).not.toContain(ID_TOKEN);
    expect(JSON.stringify(body)).not.toContain('SECRET_CTX');
    expect(body.error).toMatch(/reload credentials/i);
    // The one-shot code is SPENT (the identity API accepted it) — the flow is
    // deleted, not left around to re-verify against a consumed context.
    expect(getFlow(flowId)).toBeUndefined();
  });

  it('validates shapes: missing flowId or a non-numeric/short code → 400, nothing verified', async () => {
    for (const body of [
      {},
      { flowId: 'f' },
      { flowId: 'f', otpCode: 'abcdef' },
      { flowId: 'f', otpCode: '12' },
      { flowId: 42, otpCode: '123456' },
    ]) {
      const res = await POST(req(body));
      expect(res.status).toBe(400);
      expect((await res.json()).errorKind).toBeUndefined();
    }
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
  });

  it('400 "Invalid JSON body" for an unparseable body, nothing verified', async () => {
    const res = await POST(
      routeRequest('/api/onezero/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json{{{',
      })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
  });

  it.each([['null'], ['[]'], ['7']])(
    '400 (not an uncaught throw) for a JSON body that is not an object: %s',
    async (raw) => {
      const res = await POST(
        routeRequest('/api/onezero/otp/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        })
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Request body must be a JSON object' });
      expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    }
  );

  it('credential store not ready at verify time → 503 WITHOUT consuming the code', async () => {
    const flowId = storedFlow();
    mocks.getBankCredentialsMap.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });

    const res = await POST(req({ flowId, otpCode: '123456' }));

    expect(res.status).toBe(503);
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    expect(getFlow(flowId)).toBeDefined();
  });

  it('rejects a cross-site POST before touching anything', async () => {
    const res = await POST(
      routeRequest('/api/onezero/otp/verify', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    );

    expect(res.status).toBe(403);
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    expect(mocks.updateBankField).not.toHaveBeenCalled();
  });
});

describe('POST /api/onezero/otp/verify — what the log keeps (DECISIONS #174)', () => {
  const log = logCapture();
  beforeEach(() => log.start());
  afterEach(() => log.stop());
  const failed = (path: string, status: number) =>
    new OneZeroOtpError(`POST ${path} failed: ${status}`, { path, kind: 'http', status });
  const verify = () => POST(req({ flowId: storedFlow(), otpCode: '123456' }));
  const last = async () => (await log.records()).at(-1);

  it('which token was saved, and whether 1Password has it', async () => {
    mocks.updateBankField.mockReturnValue({ persisted: false });
    await verify();
    expect(await log.records()).toMatchObject([
      { event: 'onezero.token_saved', attrs: { reusable: true, persisted: false } },
      { event: 'route.completed' },
    ]);
  });

  it('what OneZero answered to a code it did not accept', async () => {
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(failed('/otp/verify', 401));
    await verify();
    expect(await last()).toMatchObject({
      event: 'route.refused',
      attrs: { reason: 'badCode' },
      error: { message: 'The code was not accepted: POST /otp/verify failed: 401' },
    });
  });

  it('why OneZero could not check the code', async () => {
    mocks.verifyOneZeroOtp.mockRejectedValueOnce(failed('/otp/verify', 503));
    await verify();
    expect((await last())?.error?.causes?.[0]).toMatchObject({
      name: 'OneZeroOtpError',
      message: 'POST /otp/verify failed: 503',
    });
  });

  it('why the long-lived token could not be had', async () => {
    mocks.getOneZeroIdToken.mockRejectedValueOnce(failed('/getIdToken', 503));
    await verify();
    expect((await log.records())[0]).toMatchObject({
      event: 'onezero.exchange_failed',
      level: 'warn',
      error: { code: 'ONEZERO_EXCHANGE_FAILED', message: 'POST /getIdToken failed: 503' },
    });
  });

  it('why the token could not be stored after the code was spent', async () => {
    mocks.updateBankField.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });
    await verify();
    expect(await last()).toMatchObject({
      event: 'route.failed',
      attrs: { status: 503 },
      error: { causes: [{ name: 'CredentialsNotLoadedError' }] },
    });
    const text = await log.text();
    for (const secret of ['NEW_SECRET_TOKEN', ID_TOKEN, 'SECRET_CTX', 'SECRET_PW', '123456']) {
      expect(text).not.toContain(secret);
    }
  });
});
