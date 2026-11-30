import {
  addDaysYmd,
  ymdWindow,
  israelYmd,
  israelDayStartMs,
  israelDayEndMs,
  ymdProblem,
} from './calendar.js';

const ZONES = ['UTC', 'Asia/Jerusalem', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];

describe.each(ZONES)('calendar arithmetic under TZ=%s', (tz) => {
  const prev = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = tz;
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  });

  it('addDaysYmd steps across month, year and leap boundaries', () => {
    expect(addDaysYmd('2025-03-10', -1)).toBe('2025-03-09');
    expect(addDaysYmd('2025-12-31', 1)).toBe('2026-01-01');
    expect(addDaysYmd('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysYmd('2024-02-29', 1)).toBe('2024-03-01');
    expect(addDaysYmd('2025-03-01', -1)).toBe('2025-02-28');
    expect(addDaysYmd('2025-06-15', 0)).toBe('2025-06-15');
  });

  it('ymdWindow returns 2N+1 consecutive days centred on the input', () => {
    expect(ymdWindow('2025-03-10', 3)).toEqual([
      '2025-03-07',
      '2025-03-08',
      '2025-03-09',
      '2025-03-10',
      '2025-03-11',
      '2025-03-12',
      '2025-03-13',
    ]);
    expect(ymdWindow('2025-12-31', 1)).toEqual(['2025-12-30', '2025-12-31', '2026-01-01']);
    expect(ymdWindow('2025-03-10', 0)).toEqual(['2025-03-10']);
  });

  describe('Israel wall-clock — host TZ must not matter', () => {
    it.each([
      ['2025-01-15T22:00:00.000Z', '2025-01-16', 'winter: 22:00Z is 00:00 IST the next day'],
      ['2025-01-15T21:59:59.999Z', '2025-01-15', 'winter: one ms before midnight IST'],
      [
        '2026-05-09T21:00:00.000Z',
        '2026-05-10',
        "summer: the scraper's local-midnight instant for May 10 (+3h)",
      ],
      ['2025-06-10T21:30:00.000Z', '2025-06-11', 'summer: 21:30Z is 00:30 IDT the next day'],
      ['2025-06-10T20:59:59.999Z', '2025-06-10', 'summer: one ms before midnight IDT'],
      [
        '2026-03-26T22:00:00.000Z',
        '2026-03-27',
        'DST-start day begins at 22:00Z (+2h still in force at 00:00)',
      ],
      ['2026-03-27T00:00:00.000Z', '2026-03-27', '03:00 IDT, right after the 02:00→03:00 switch'],
      [
        '2026-10-24T21:00:00.000Z',
        '2026-10-25',
        'DST-end day begins at 21:00Z (+3h still in force at 00:00)',
      ],
      ['2026-10-25T21:59:59.999Z', '2026-10-25', 'the DST-end day lasts 25 hours'],
      ['2026-10-25T22:00:00.000Z', '2026-10-26', 'first instant of the day after the switch'],
    ])('israelYmd(%s) → %s (%s)', (iso, ymd) => {
      expect(israelYmd(Date.parse(iso))).toBe(ymd);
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

    it('the DST-START day (2026-03-27, 02:00→03:00) is 23 hours long — proves the second offset pass', () => {
      // A single pass reads the offset at 2026-03-27T00:00Z, where Israel is ALREADY on +3h,
      // and lands on 21:00Z — an hour before the day actually began.
      expect(new Date(israelDayStartMs('2026-03-27')).toISOString()).toBe(
        '2026-03-26T22:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-03-27')).toISOString()).toBe('2026-03-27T20:59:59.999Z');
      expect(israelDayEndMs('2026-03-27') - israelDayStartMs('2026-03-27') + 1).toBe(
        23 * 3600 * 1000
      );
    });

    it('the DST-END day (2026-10-25, 02:00→01:00) is 25 hours long', () => {
      expect(new Date(israelDayStartMs('2026-10-25')).toISOString()).toBe(
        '2026-10-24T21:00:00.000Z'
      );
      expect(new Date(israelDayEndMs('2026-10-25')).toISOString()).toBe('2026-10-25T21:59:59.999Z');
      expect(israelDayEndMs('2026-10-25') - israelDayStartMs('2026-10-25') + 1).toBe(
        25 * 3600 * 1000
      );
    });

    it.each([
      '2026-01-01',
      '2026-03-27',
      '2026-03-28',
      '2026-06-15',
      '2026-10-25',
      '2026-10-26',
      '2026-12-31',
    ])(
      '%s: day bounds round-trip through israelYmd and are adjacent to the neighbouring days',
      (ymd) => {
        expect(israelYmd(israelDayStartMs(ymd))).toBe(ymd);
        expect(israelYmd(israelDayStartMs(ymd) - 1)).toBe(addDaysYmd(ymd, -1));
        expect(israelYmd(israelDayEndMs(ymd))).toBe(ymd);
        expect(israelYmd(israelDayEndMs(ymd) + 1)).toBe(addDaysYmd(ymd, 1));
      }
    );

    it('rejects a non-YYYY-MM-DD string and a non-finite instant', () => {
      expect(() => israelDayStartMs('2026/05/01')).toThrow(/YYYY-MM-DD/);
      expect(() => israelDayEndMs('2026-5-1')).toThrow(/YYYY-MM-DD/);
      expect(() => israelYmd(Number.NaN)).toThrow(/invalid instant/);
    });

    it('rejects a well-shaped but unreal date (rolled-over day/month)', () => {
      expect(() => israelDayStartMs('2026-02-30')).toThrow(/not a real/);
      expect(() => israelDayEndMs('2026-13-01')).toThrow(/not a real/);
    });

    it.each([
      ['2026-05-01', null],
      ['2026-02-29', 'unreal'], // 2026 is not a leap year
      ['2024-02-29', null],
      ['2026-02-30', 'unreal'],
      ['2026-13-01', 'unreal'],
      ['2026/05/01', 'shape'],
      ['2026-5-1', 'shape'],
      ['', 'shape'],
    ])('ymdProblem(%j) → %j', (ymd, problem) => {
      expect(ymdProblem(ymd)).toBe(problem);
    });
  });
});
