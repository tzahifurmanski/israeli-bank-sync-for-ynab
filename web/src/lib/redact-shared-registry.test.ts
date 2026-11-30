/**
 * The redaction registry is one per PROCESS, not one per copy of `redact.ts` (DECISIONS #125,
 * DECISIONS #125).
 *
 * Next bundles the boot hook and each route separately, so a production server can hold several
 * copies of `src/sync/redact.ts`. The credentials are registered once, at boot, through the boot
 * hook's copy. A registry kept at module level was therefore empty in every route's copy, and a
 * route's log line carried a password in clear. `vi.resetModules()` gives this test a second,
 * independent copy of the module, the way a second bundle does.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

// An invented value, not shaped like a key (the secret scan reads tests too).
const REGISTERED = 'invented-value-for-sam-7104';

afterEach(async () => {
  const redact = await import('@sync/redact');
  redact.clearRegisteredSecretValues();
  vi.resetModules();
});

describe('the secret-value registry', () => {
  it('a value registered through one copy of the module is redacted by another copy', async () => {
    const bootCopy = await import('@sync/redact');
    bootCopy.registerSecretValues([REGISTERED]);

    vi.resetModules();
    const routeCopy = await import('@sync/redact');

    expect(routeCopy).not.toBe(bootCopy); // really a second instance
    expect(routeCopy.redact(`login for ${REGISTERED} failed`)).toBe('login for [redacted] failed');
  });

  it('describeError in another copy redacts it too', async () => {
    const bootCopy = await import('@sync/redact');
    bootCopy.registerSecretValues([REGISTERED]);

    vi.resetModules();
    const { describeError } = await import('@sync/redact');
    expect(describeError(new Error(`upstream echoed ${REGISTERED}`))).toBe(
      'upstream echoed [redacted]'
    );
  });

  it('clearing through one copy clears it for every copy (test isolation)', async () => {
    const first = await import('@sync/redact');
    first.registerSecretValues([REGISTERED]);
    vi.resetModules();
    const second = await import('@sync/redact');
    second.clearRegisteredSecretValues();
    expect(first.redact(REGISTERED)).toBe(REGISTERED);
  });
});
