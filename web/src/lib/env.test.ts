// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { logCapture } from '@/lib/test-support/log-capture';
import { envInt } from './env';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('envInt', () => {
  it('logs a value it cannot use, by the name of the setting', async () => {
    const log = logCapture();
    await log.start();
    try {
      vi.stubEnv('SYNC_STAGGER_MS', 'abc');
      envInt('SYNC_STAGGER_MS', 45000);
      expect(await log.records()).toMatchObject([
        {
          event: 'config.value_ignored',
          error: { code: 'CONFIG_VALUE_IGNORED' },
          attrs: { name: 'SYNC_STAGGER_MS' },
        },
      ]);
    } finally {
      await log.stop();
    }
  });

  it.each([
    ['unset', undefined, 45000],
    ['empty', '', 45000],
    ['blank', '   ', 45000],
    ['a plain integer', '30000', 30000],
    ['an integer with surrounding spaces', ' 30000 ', 30000],
    ['zero', '0', 0],
  ])('%s → %s, silently', (_label, raw, expected) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (raw !== undefined) vi.stubEnv('SYNC_STAGGER_MS', raw);

    expect(envInt('SYNC_STAGGER_MS', 45000)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['not a number', 'abc', {}, '[env] SYNC_STAGGER_MS="abc" is not an integer — using 45000'],
    ['a float', '1.5', {}, '[env] SYNC_STAGGER_MS="1.5" is not an integer — using 45000'],
    [
      'below min',
      '-1',
      { min: 0 },
      '[env] SYNC_STAGGER_MS="-1" is not an integer in [0, ∞) — using 45000',
    ],
    [
      'above max',
      '7',
      { min: 1, max: 6 },
      '[env] SYNC_STAGGER_MS="7" is not an integer in [1, 6] — using 45000',
    ],
    [
      'below a bounded min',
      '0',
      { min: 1, max: 6 },
      '[env] SYNC_STAGGER_MS="0" is not an integer in [1, 6] — using 45000',
    ],
    [
      'above a max-only bound',
      '7',
      { max: 6 },
      '[env] SYNC_STAGGER_MS="7" is not an integer in (-∞, 6] — using 45000',
    ],
  ])(
    '%s → the fallback, with one warning naming the variable and the value',
    (_label, raw, bounds, warning) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('SYNC_STAGGER_MS', raw);

      expect(envInt('SYNC_STAGGER_MS', 45000, bounds)).toBe(45000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(warning);
    }
  );
});
