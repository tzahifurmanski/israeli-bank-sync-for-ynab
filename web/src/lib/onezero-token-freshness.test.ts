import { describe, it, expect, beforeEach, vi } from 'vitest';
import { oneZeroJwt } from '@sync/test-support';
import {
  markOneZeroTokenFresh,
  oneZeroTokenState,
  takeOneZeroToken,
  __resetOneZeroTokenFreshnessForTests,
} from './onezero-token-freshness';

/** A legacy single-use OTP token, as stored before DECISIONS #94 (opaque here). */
const OTP_TOKEN = 'opaque-otp-token';

beforeEach(() => {
  __resetOneZeroTokenFreshnessForTests();
});

describe('OneZero token freshness — a legacy single-use OTP token', () => {
  it('a token loaded at boot is presumed spent (it may already have logged in once)', () => {
    expect(oneZeroTokenState('OneZero', OTP_TOKEN)).toBe('spent');
    expect(takeOneZeroToken('OneZero', OTP_TOKEN)).toBe('spent');
  });

  it('a refreshed token is fresh exactly once: taking it spends it', () => {
    markOneZeroTokenFresh('OneZero');
    expect(oneZeroTokenState('OneZero', OTP_TOKEN)).toBe('fresh');
    expect(takeOneZeroToken('OneZero', OTP_TOKEN)).toBe('taken');
    expect(oneZeroTokenState('OneZero', OTP_TOKEN)).toBe('spent');
    expect(takeOneZeroToken('OneZero', OTP_TOKEN)).toBe('spent');
  });

  it('a JWT of another tokenType is still single-use', () => {
    const otpJwt = oneZeroJwt({ tokenType: 'otpToken' });
    expect(takeOneZeroToken('OneZero', otpJwt)).toBe('spent');
  });

  it('is tracked per credential item', () => {
    markOneZeroTokenFresh('OneZero-A');
    expect(oneZeroTokenState('OneZero-B', OTP_TOKEN)).toBe('spent');
    expect(takeOneZeroToken('OneZero-A', OTP_TOKEN)).toBe('taken');
  });

  it('survives a second module instance (Next dev bundles routes separately)', async () => {
    markOneZeroTokenFresh('OneZero');
    vi.resetModules();
    const again = await import('./onezero-token-freshness');
    expect(again.oneZeroTokenState('OneZero', OTP_TOKEN)).toBe('fresh');
  });
});

describe('OneZero token freshness — a stored idToken (DECISIONS #94)', () => {
  it('is reusable from boot, every time, and taking it spends nothing', () => {
    const idToken = oneZeroJwt();
    expect(oneZeroTokenState('OneZero', idToken)).toBe('reusable');
    expect(takeOneZeroToken('OneZero', idToken)).toBe('reusable');
    expect(takeOneZeroToken('OneZero', idToken)).toBe('reusable');
    expect(oneZeroTokenState('OneZero', idToken)).toBe('reusable');
  });

  it('does not consume a fresh mark left for the item', () => {
    markOneZeroTokenFresh('OneZero');
    expect(takeOneZeroToken('OneZero', oneZeroJwt())).toBe('reusable');
    expect(oneZeroTokenState('OneZero', OTP_TOKEN)).toBe('fresh');
  });

  it('no stored token at all is never reusable', () => {
    expect(takeOneZeroToken('OneZero', undefined)).toBe('spent');
  });
});
