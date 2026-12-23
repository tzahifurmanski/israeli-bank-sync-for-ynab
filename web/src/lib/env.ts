import { logEvent } from '@sync/log-file';

/**
 * Read an integer from the environment, or fall back. `Number('abc')` is NaN and `Number('')`
 * is 0 — both used to reach the sync worker unchecked (a NaN `staggerMs` serialises as `null`
 * in the JobSpec). A set-but-invalid value is reported once per read, naming the variable, so
 * a typo is visible in the server terminal instead of quietly changing a default. Read at
 * CALL time, never at module load, so a restarted server (and a test's `vi.stubEnv`) sees the
 * current environment.
 */
export function envInt(
  name: string,
  fallback: number,
  bounds: { min?: number; max?: number } = {}
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  const min = bounds.min ?? Number.MIN_SAFE_INTEGER;
  const max = bounds.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(value) || value < min || value > max) {
    // Interval notation: a bounded side is closed (`[0`, `6]`), an unbounded one open (`(-∞`, `∞)`).
    const lo = bounds.min !== undefined ? `[${bounds.min}` : '(-∞';
    const hi = bounds.max !== undefined ? `${bounds.max}]` : '∞)';
    const range = bounds.min !== undefined || bounds.max !== undefined ? ` in ${lo}, ${hi}` : '';
    logEvent('config.value_ignored', {
      msg: `[env] ${name}="${raw}" is not an integer${range} — using ${fallback}`,
      code: 'CONFIG_VALUE_IGNORED',
      attrs: { name },
    });
    return fallback;
  }
  return value;
}
