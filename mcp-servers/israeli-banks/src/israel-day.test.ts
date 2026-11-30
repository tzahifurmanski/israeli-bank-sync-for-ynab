import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { israelDayStartMs, israelDayEndMs } from './israel-day.js';

// Mirror of src/sync/calendar.test.ts's Israel table (incl. the host-TZ matrix) — keep the two in step.
const ZONES = ['UTC', 'Asia/Jerusalem', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];

describe.each(ZONES)(
  'israel-day under TZ=%s (copy of src/sync/calendar.ts Israel helpers — rootDir boundary)',
  (tz) => {
    const prev = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = tz;
    });
    afterAll(() => {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    });

    it('bounds a winter day with +2h', () => {
      expect(new Date(israelDayStartMs('2026-01-15')).toISOString()).toBe(
        '2026-01-14T22:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-01-15')).toISOString()).toBe('2026-01-15T21:59:59.999Z');
    });
    it('bounds a summer day with +3h', () => {
      expect(new Date(israelDayStartMs('2026-05-01')).toISOString()).toBe(
        '2026-04-30T21:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-05-01')).toISOString()).toBe('2026-05-01T20:59:59.999Z');
    });
    it('the DST-START day (2026-03-27) is 23 hours long — proves the second offset pass', () => {
      expect(new Date(israelDayStartMs('2026-03-27')).toISOString()).toBe(
        '2026-03-26T22:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-03-27')).toISOString()).toBe('2026-03-27T20:59:59.999Z');
    });
    it('the DST-END day (2026-10-25) is 25 hours long', () => {
      expect(new Date(israelDayStartMs('2026-10-25')).toISOString()).toBe(
        '2026-10-24T21:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-10-25')).toISOString()).toBe('2026-10-25T21:59:59.999Z');
    });
    it('rejects a non-YYYY-MM-DD string and an unreal date', () => {
      expect(() => israelDayStartMs('2026/05/01')).toThrow(/YYYY-MM-DD/);
      expect(() => israelDayEndMs('2026-02-30')).toThrow(/not a real/);
    });
  }
);
