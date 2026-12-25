import { describe, it, expect, beforeEach } from 'vitest';
import {
  createFlow,
  getFlow,
  deleteFlow,
  recordFailedAttempt,
  canRequestCode,
  recordRequestAttempt,
  FLOW_TTL_MS,
  MAX_VERIFY_ATTEMPTS,
  REQUEST_MIN_INTERVAL_MS,
  __resetOtpFlowsForTests,
} from './onezero-otp-flows';

const T0 = 1_750_000_000_000;
const entry = {
  login: { itemName: 'OneZero', provider: 'oneZero' },
  otpContext: 'CTX-1',
  phone: '+972500000000',
  phoneFromClient: false,
};

beforeEach(() => __resetOtpFlowsForTests());

describe('onezero-otp-flows', () => {
  it('round-trips create → get with the stored fields, createdAt, and zeroed attempts', () => {
    const flowId = createFlow(entry, T0);
    expect(typeof flowId).toBe('string');
    expect(flowId.length).toBeGreaterThan(0);
    expect(getFlow(flowId, T0)).toEqual({ ...entry, createdAt: T0, attempts: 0 });
  });

  it('returns undefined for an unknown flowId', () => {
    createFlow(entry, T0);
    expect(getFlow('nope', T0)).toBeUndefined();
  });

  it('getFlow does NOT consume the entry (a rejected code re-reads the same flow)', () => {
    const flowId = createFlow(entry, T0);
    expect(getFlow(flowId, T0)).toBeDefined();
    expect(getFlow(flowId, T0)).toBeDefined();
  });

  it('deleteFlow removes the entry (successful-verify semantics)', () => {
    const flowId = createFlow(entry, T0);
    deleteFlow(flowId);
    expect(getFlow(flowId, T0)).toBeUndefined();
  });

  it('an entry survives up to exactly the TTL and expires after it', () => {
    const flowId = createFlow(entry, T0);
    expect(getFlow(flowId, T0 + FLOW_TTL_MS)).toBeDefined();
    expect(getFlow(flowId, T0 + FLOW_TTL_MS + 1)).toBeUndefined();
  });

  it('an expired entry is PRUNED on access, not just hidden — a later read with an old clock stays undefined', () => {
    const flowId = createFlow(entry, T0);
    expect(getFlow(flowId, T0 + FLOW_TTL_MS + 1)).toBeUndefined();
    // If expiry were only a read-time filter, this pre-TTL clock would resurrect it.
    expect(getFlow(flowId, T0)).toBeUndefined();
  });

  it('SINGLE-PENDING: creating a new flow invalidates any existing one', () => {
    const oldId = createFlow(entry, T0);
    const newId = createFlow({ ...entry, otpContext: 'CTX-2' }, T0 + 1000);
    expect(getFlow(oldId, T0 + 1000)).toBeUndefined();
    expect(getFlow(newId, T0 + 1000)?.otpContext).toBe('CTX-2');
  });

  it('flow ids are unique per create', () => {
    const a = createFlow(entry, T0);
    const b = createFlow(entry, T0);
    expect(a).not.toBe(b);
  });
});

describe('onezero-otp-flows — verify-attempt cap', () => {
  it(`keeps the flow (with a running count) below ${MAX_VERIFY_ATTEMPTS} failures and deletes it at the cap`, () => {
    const flowId = createFlow(entry, T0);
    for (let i = 1; i < MAX_VERIFY_ATTEMPTS; i++) {
      recordFailedAttempt(flowId);
      expect(getFlow(flowId, T0)?.attempts).toBe(i);
    }
    recordFailedAttempt(flowId); // the capping failure
    expect(getFlow(flowId, T0)).toBeUndefined();
  });

  it('is a no-op for an unknown flowId', () => {
    expect(() => recordFailedAttempt('nope')).not.toThrow();
  });
});

describe('onezero-otp-flows — request throttle', () => {
  it('allows the first request, blocks within the interval, and re-allows at exactly the interval', () => {
    expect(canRequestCode(T0)).toBe(true);
    recordRequestAttempt(T0); // an ATTEMPT (success or not) records the clock
    expect(canRequestCode(T0 + REQUEST_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(canRequestCode(T0 + REQUEST_MIN_INTERVAL_MS)).toBe(true);
  });

  it('the throttle basis is the LAST request attempt', () => {
    recordRequestAttempt(T0);
    recordRequestAttempt(T0 + REQUEST_MIN_INTERVAL_MS);
    expect(canRequestCode(T0 + REQUEST_MIN_INTERVAL_MS + 1)).toBe(false);
    expect(canRequestCode(T0 + 2 * REQUEST_MIN_INTERVAL_MS)).toBe(true);
  });

  it('createFlow does NOT arm the throttle — recordRequestAttempt is the single stamping point', () => {
    // The request route stamps the clock BEFORE awaiting the identity API (so
    // failed requests throttle too); stamping again in createFlow would make
    // the successful path double-stamp and hide a missing route-side stamp.
    createFlow(entry, T0);
    expect(canRequestCode(T0)).toBe(true);
  });
});
