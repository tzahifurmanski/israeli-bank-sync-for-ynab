import { describe, it, expect } from 'vitest';
import {
  parseSyncMonths,
  monthsLabel,
  MONTHS_OPTIONS,
  SYNC_MONTHS_MIN,
  SYNC_MONTHS_MAX,
} from './sync-months';

describe('parseSyncMonths', () => {
  it('accepts undefined — ok with no months, so the server default applies', () => {
    expect(parseSyncMonths(undefined)).toEqual({ ok: true });
  });

  it('accepts the 1–12 bounds, including more than one provider window', () => {
    expect(parseSyncMonths(1)).toEqual({ ok: true, months: 1 });
    expect(parseSyncMonths(7)).toEqual({ ok: true, months: 7 });
    expect(parseSyncMonths(12)).toEqual({ ok: true, months: 12 });
  });

  it.each([0, 13, 2.5, '3', null])('rejects %j with a clear error', (value) => {
    const result = parseSyncMonths(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/between 1 and 12/);
  });
});

describe('MONTHS_OPTIONS', () => {
  it('spans exactly the bounds the validator accepts, with pluralized labels', () => {
    expect(MONTHS_OPTIONS.map((o) => o.value)).toEqual(
      Array.from({ length: SYNC_MONTHS_MAX - SYNC_MONTHS_MIN + 1 }, (_, i) =>
        String(SYNC_MONTHS_MIN + i)
      )
    );
    expect(MONTHS_OPTIONS[0]).toEqual({ value: '1', label: '1 month' });
    expect(MONTHS_OPTIONS.at(-1)).toEqual({ value: '12', label: '12 months' });
    for (const opt of MONTHS_OPTIONS) {
      expect(parseSyncMonths(Number(opt.value))).toEqual({ ok: true, months: Number(opt.value) });
    }
  });
});

describe('monthsLabel', () => {
  it('is singular for 1 and plural otherwise — the dropdown and the confirm share it', () => {
    expect(monthsLabel(1)).toBe('1 month');
    expect(monthsLabel(2)).toBe('2 months');
    expect(monthsLabel(12)).toBe('12 months');
  });
});
