import {
  splitDateRange,
  formatWindowLog,
  maxMonthsForProvider,
  syncLookbackStart,
  fallbackFetchStart,
  type DateWindow,
} from './sync-windows.js';
import { utcYmd } from './calendar.js';
import { HEADLESS_PROVIDERS, INTERACTIVE_PROVIDERS } from './sync-events.js';

/**
 * Fixed clock so every "today"-dependent assertion is deterministic — mirrors the
 * injected-clock pattern in `dashboard-view.test.ts` (`now` as ms epoch).
 */
const NOW = Date.parse('2026-05-31T12:00:00.000Z'); // "today" = 2026-05-31

/** Day math for the checks below, kept apart from `calendar.ts` (the code under test uses it). */
const ONE_HOUR = 60 * 60 * 1000;
const ONE_DAY = 24 * ONE_HOUR;
const ymdToUtc = (s: string): number => Date.parse(`${s}T12:00:00.000Z`);
const addDaysYmd = (s: string, n: number): string =>
  new Date(ymdToUtc(s) + n * ONE_DAY).toISOString().slice(0, 10);

/**
 * Israel's calendar date of an instant and the UTC offset in force then (2 or 3 hours), from a
 * formatter of this file's own, not `calendar.ts`'s (the code under test uses that one).
 */
const israelClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
});
function israelDateAndOffset(ms: number): { ymd: string; offsetHours: number } {
  const parts = Object.fromEntries(
    israelClock.formatToParts(new Date(ms)).map((p) => [p.type, p.value])
  );
  const ymd = `${parts.year}-${parts.month}-${parts.day}`;
  const offsetHours = (Number(parts.hour) - new Date(ms).getUTCHours() + 24) % 24;
  return { ymd, offsetHours };
}
const israelToday = (ms: number): string => israelDateAndOffset(ms).ymd;

/**
 * The longest real span of `cap` whole calendar months, in days: 184 for 6 (Mar–Aug,
 * Jul–Dec), 92 for 3, 123 for 4, 366 for 12 across a leap day. A window anchored on a
 * clamped day (Apr 30 from a 31st) may run past its own start + cap months by a day or
 * three, but never past the longest genuine cap-month window.
 */
function longestCapSpanDays(cap: number): number {
  let longest = 0;
  for (let year = 2025; year <= 2029; year++) {
    for (let month = 0; month < 12; month++) {
      const days = (Date.UTC(year, month + cap, 1) - Date.UTC(year, month, 1)) / ONE_DAY;
      longest = Math.max(longest, days);
    }
  }
  return longest;
}

/**
 * Everything wrong with a split, as a list (empty = fine). A split must cover
 * [start, endEff] exactly and in order, each window must start the day after the previous
 * one ends (no gap, no overlap), and no window may be longer than `longestDays`.
 */
function windowProblems(
  windows: DateWindow[],
  start: string,
  endEff: string,
  longestDays: number
): string[] {
  const problems: string[] = [];
  if (windows[0]?.start !== start) problems.push('first start');
  if (windows.at(-1)?.end !== endEff) problems.push('last end');
  windows.forEach((w, i) => {
    const prev = windows[i - 1];
    if (prev && w.start !== addDaysYmd(prev.end, 1)) problems.push(`gap/overlap at ${w.start}`);
    const days = (ymdToUtc(w.end) - ymdToUtc(w.start)) / ONE_DAY + 1;
    if (days < 1 || days > longestDays) problems.push(`${w.start}..${w.end} is ${days} days`);
  });
  return problems;
}

function assertCoversContiguously(
  windows: DateWindow[],
  start: string,
  endEff: string,
  maxMonths: number
): void {
  expect(windowProblems(windows, start, endEff, longestCapSpanDays(maxMonths))).toEqual([]);
}

describe('splitDateRange', () => {
  it('returns a single window when the span is shorter than maxMonths', () => {
    expect(splitDateRange('2026-03-01', '2026-03-15', 4, NOW)).toEqual([
      { start: '2026-03-01', end: '2026-03-15' },
    ]);
  });

  it('returns a single window at the exact maxMonths boundary', () => {
    // 2026-01-01 .. 2026-04-30 is exactly 4 calendar months.
    expect(splitDateRange('2026-01-01', '2026-04-30', 4, NOW)).toEqual([
      { start: '2026-01-01', end: '2026-04-30' },
    ]);
  });

  it('splits a >maxMonths span into contiguous ≤maxMonths windows (clean day-1 case)', () => {
    expect(splitDateRange('2025-01-01', '2026-01-31', 4, NOW)).toEqual([
      { start: '2025-01-01', end: '2025-04-30' },
      { start: '2025-05-01', end: '2025-08-31' },
      { start: '2025-09-01', end: '2025-12-31' },
      { start: '2026-01-01', end: '2026-01-31' },
    ]);
  });

  it('respects a custom maxMonths (3-month windows over a year)', () => {
    expect(splitDateRange('2025-01-01', '2025-12-31', 3, NOW)).toEqual([
      { start: '2025-01-01', end: '2025-03-31' },
      { start: '2025-04-01', end: '2025-06-30' },
      { start: '2025-07-01', end: '2025-09-30' },
      { start: '2025-10-01', end: '2025-12-31' },
    ]);
  });

  it('defaults end to today (from injected now) when omitted', () => {
    expect(splitDateRange('2026-04-01', undefined, 4, NOW)).toEqual([
      { start: '2026-04-01', end: '2026-05-31' },
    ]);
  });

  it('clamps a future end down to today', () => {
    // end far in the future collapses to today (2026-05-31).
    expect(splitDateRange('2026-04-01', '2026-12-31', 4, NOW)).toEqual([
      { start: '2026-04-01', end: '2026-05-31' },
    ]);
  });

  // "Today" is Israel's date, not UTC's (DECISIONS #124). The worker turns the last window's
  // end into the END of that Israel day (`toDate`), so between Israel midnight and the UTC
  // date change (00:00–02:00 IST, 00:00–03:00 IDT) a UTC "today" ended the fetch at the end
  // of YESTERDAY in Israel: the rows posted since midnight waited for the next sync.
  describe("clamps to Israel's today, also between Israel midnight and the UTC date change", () => {
    const AT_01_00_IST = Date.parse('2026-01-14T23:00:00.000Z'); // 2026-01-15 01:00 in Israel
    const AT_01_30_IDT = Date.parse('2026-07-14T22:30:00.000Z'); // 2026-07-15 01:30 in Israel
    const AT_23_30_IST = Date.parse('2026-01-14T21:30:00.000Z'); // 2026-01-14 23:30 in Israel

    it.each([
      ['01:00 IST', AT_01_00_IST, '2026-01-01', '2026-01-15'],
      ['01:30 IDT', AT_01_30_IDT, '2026-07-01', '2026-07-15'],
      ['23:30 IST, before Israel midnight', AT_23_30_IST, '2026-01-01', '2026-01-14'],
    ])('at %s the last window ends on the Israel date', (_label, now, start, today) => {
      expect(splitDateRange(start, undefined, 4, now)).toEqual([{ start, end: today }]);
      expect(splitDateRange(start, '2026-12-31', 4, now)).toEqual([{ start, end: today }]);
    });

    it('fetches the Israel day that has just begun, which UTC has not reached yet', () => {
      expect(splitDateRange('2026-01-15', undefined, 4, AT_01_00_IST)).toEqual([
        { start: '2026-01-15', end: '2026-01-15' },
      ]);
      expect(splitDateRange('2026-01-16', undefined, 4, AT_01_00_IST)).toEqual([]);
    });
  });

  it('returns [] when start is after the effective end', () => {
    expect(splitDateRange('2026-06-01', '2026-05-01', 4, NOW)).toEqual([]);
  });

  it('returns [] when start is in the future (past today)', () => {
    expect(splitDateRange('2026-12-01', undefined, 4, NOW)).toEqual([]);
  });

  it('handles a single-day range', () => {
    expect(splitDateRange('2026-05-10', '2026-05-10', 4, NOW)).toEqual([
      { start: '2026-05-10', end: '2026-05-10' },
    ]);
  });

  it('captures the leap day (Feb 29 2028) on a 1-month split', () => {
    const LEAP_NOW = Date.parse('2028-12-31T12:00:00.000Z');
    expect(splitDateRange('2028-01-01', '2028-03-01', 1, LEAP_NOW)).toEqual([
      { start: '2028-01-01', end: '2028-01-31' },
      { start: '2028-02-01', end: '2028-02-29' },
      { start: '2028-03-01', end: '2028-03-01' },
    ]);
  });

  it('produces contiguous coverage for a month-end start (irregular but safe)', () => {
    const windows = splitDateRange('2025-01-31', '2025-04-30', 1, NOW);
    assertCoversContiguously(windows, '2025-01-31', '2025-04-30', 1);
  });

  // Regression (a Dependabot pull request went red on 2026-10-30, and the bug was ours): each
  // window used to start the day after the previous window's CLAMPED end, so a start on
  // the 29th–31st drifted a day or more earlier with every short month, and the last
  // window became a one-day sliver. For Hapoalim at months=12 that sliver is a THIRD
  // visible-browser login. Every window is anchored to the original start instead.
  it('anchors windows to the original start: 2025-10-31, cap 6, today 2026-10-30 → two windows', () => {
    const NOW_2026_10_30 = Date.parse('2026-10-30T16:27:00.000Z');
    expect(splitDateRange('2025-10-31', undefined, 6, NOW_2026_10_30)).toEqual([
      { start: '2025-10-31', end: '2026-04-29' }, // Oct 31 + 6 months clamps to Apr 30
      { start: '2026-04-30', end: '2026-10-30' }, // Oct 31 + 12 months is Oct 31 again
    ]);
  });

  it('keeps a 31st start on its own grid through short months (1-month windows)', () => {
    // The old chaining gave five windows here: …, 03-28..04-27, 04-28..05-27, 05-28..05-30.
    expect(splitDateRange('2025-01-31', '2025-05-30', 1, NOW)).toEqual([
      { start: '2025-01-31', end: '2025-02-27' },
      { start: '2025-02-28', end: '2025-03-30' },
      { start: '2025-03-31', end: '2025-04-29' },
      { start: '2025-04-30', end: '2025-05-30' },
    ]);
  });

  it('covers a long historical range contiguously with default maxMonths', () => {
    const windows = splitDateRange('2024-06-15', '2026-05-31', 4, NOW);
    assertCoversContiguously(windows, '2024-06-15', '2026-05-31', 4);
  });

  it('throws a clear error on a malformed start date', () => {
    expect(() => splitDateRange('2026/01/01', undefined, 4, NOW)).toThrow(/YYYY-MM-DD/);
    expect(() => splitDateRange('not-a-date', undefined, 4, NOW)).toThrow(/YYYY-MM-DD/);
  });

  it('throws a clear error on a malformed end date', () => {
    expect(() => splitDateRange('2026-01-01', '2026-13-40', 4, NOW)).toThrow(/YYYY-MM-DD/);
  });
});

describe('formatWindowLog', () => {
  it('summarizes a single window with the provider, count, cap, and bounds', () => {
    expect(formatWindowLog('isracard', [{ start: '2026-03-01', end: '2026-06-01' }], 3)).toBe(
      '[sync] isracard: 1 window (<=3mo) 2026-03-01..2026-06-01'
    );
  });

  it('summarizes multiple windows (plural) with each bound, comma-separated', () => {
    const windows: DateWindow[] = [
      { start: '2025-01-01', end: '2025-04-30' },
      { start: '2025-05-01', end: '2025-08-31' },
    ];
    expect(formatWindowLog('visaCal', windows, 4)).toBe(
      '[sync] visaCal: 2 windows (<=4mo) 2025-01-01..2025-04-30, 2025-05-01..2025-08-31'
    );
  });

  it('handles an empty window list (nothing in range)', () => {
    expect(formatWindowLog('max', [], 4)).toBe('[sync] max: 0 windows (<=4mo)');
  });

  it('round-trips with splitDateRange output (≤6-month windowing, real 3-month case)', () => {
    const windows = splitDateRange('2026-03-01', '2026-06-01', 3, NOW);
    expect(formatWindowLog('isracard', windows, 3)).toContain('1 window (<=3mo)');
    expect(formatWindowLog('isracard', windows, 3)).toContain('2026-03-01..');
  });

  it('contains no secrets — only the provider label and dates', () => {
    const line = formatWindowLog('oneZero', [{ start: '2026-01-01', end: '2026-03-01' }], 4);
    expect(line).not.toMatch(/op:\/\/|password|token/i);
  });
});

describe('maxMonthsForProvider', () => {
  it.each([
    ['isracard', 3],
    ['amex', 3],
    ['hapoalim', 6],
    ['max', 4],
    ['visaCal', 4],
    ['oneZero', 12],
    ['somethingElse', 4],
  ])('%s → %d months per window', (provider, months) => {
    expect(maxMonthsForProvider(provider)).toBe(months);
  });

  // Each window is its own login, and a OneZero login uses up the long-term OTP token
  // (measured 2026-09-30: at months=6 window 1 fetched 35 rows, window 2's login was
  // refused as an expired token). Every lookback the dropdown offers (1–12) must be ONE
  // window for OneZero.
  // Starts are what `syncLookbackStart(n)` yields for today (NOW) = 2026-05-31.
  it.each([
    [1, '2026-05-01'],
    [6, '2025-12-01'],
    [12, '2025-06-01'],
  ])('oneZero: a %d-month lookback is a single window (one login)', (_months, start) => {
    const windows = splitDateRange(start, undefined, maxMonthsForProvider('oneZero'), NOW);
    expect(windows).toEqual([{ start, end: '2026-05-31' }]);
  });
});

describe('syncLookbackStart', () => {
  it.each([
    ['2026-11-14T12:00:00Z', 12, '2025-11-15'],
    ['2026-11-30T12:00:00Z', 6, '2026-06-01'], // the +1 day runs into December first
    ['2026-03-30T12:00:00Z', 1, '2026-03-03'], // 03-31 − 1 month = "Feb 31" → Mar 3 (later, never earlier)
    // 02:30 in Israel winter, looking back into summer, is not a day early: the arithmetic
    // reads no host time zone. Jest cannot change TZ at runtime; `sync-jobs.test.ts` runs
    // this case as Asia/Jerusalem, and CI runs this file under TZ=UTC too.
    ['2026-01-15T00:30:00Z', 6, '2025-07-16'],
    // Today is Israel's date (DECISIONS #124), the same one `splitDateRange` clamps to: between
    // Israel midnight and the UTC date change it is already the next day.
    ['2026-01-14T23:00:00Z', 6, '2025-07-16'], // 01:00 IST on 01-15
    ['2026-07-14T22:30:00Z', 12, '2025-07-16'], // 01:30 IDT on 07-15
    ['2026-11-29T22:30:00Z', 6, '2026-06-01'], // 00:30 IST on 11-30, the clamp edge
    ['2026-01-14T21:30:00Z', 6, '2025-07-15'], // 23:30 IST on 01-14, before Israel midnight
  ])('at %s, %i month(s) back starts on %s', (now, months, start) => {
    expect(syncLookbackStart(months, Date.parse(now))).toBe(start);
  });
});

describe('splitDateRange × syncLookbackStart sweep: every lookback the dropdown offers', () => {
  // Every cap a synced provider has (isracard/amex 3, max/visaCal 4, hapoalim 6, oneZero 12), plus 1.
  const CAPS = [
    ...new Set([1, ...[...HEADLESS_PROVIDERS, ...INTERACTIVE_PROVIDERS].map(maxMonthsForProvider)]),
  ];
  const MONTHS_MAX = 12; // ≥ SYNC_MONTHS_MAX (web/src/lib/sync-months.ts); sync-jobs.test.ts pins it

  // Every day of 2026–2028 (incl. the 2028 leap day) × months 1–12 × every cap, each day at
  // a different hour so every hour of the day is covered, and on every day also at 21:30,
  // 22:30 and 23:30 UTC: past Israel midnight but before the UTC date change in daylight time
  // (21:00–24:00 UTC) and, for the last two, in standard time (22:00–24:00 UTC). Each case
  // must split into exactly ceil(months / cap) windows (each window is a bank login) that
  // pass `windowProblems` and end on Israel's today, so the run fetches the rows posted
  // since Israel midnight. The old chained split failed this on the 29th–31st (DECISIONS
  // #82); a UTC today on either side failed the band (DECISIONS #124).
  it('splits into exactly ceil(months / cap) windows covering start..Israel today, every day of 2026–2028', () => {
    const longest = new Map(CAPS.map((cap) => [cap, longestCapSpanDays(cap)]));
    const firstDay = Date.UTC(2026, 0, 1);
    const dayCount = (Date.UTC(2028, 11, 31) - firstDay) / ONE_DAY + 1;
    const HALF_HOUR = 30 * 60 * 1000;
    const failures: string[] = [];
    // Clocks where Israel's date is already the next UTC date, by the offset in force.
    const band = { ist: 0, idt: 0 };
    for (let i = 0; i < dayCount; i++) {
      const midnightUtc = firstDay + i * ONE_DAY;
      const clocks = [
        midnightUtc + (i % 24) * ONE_HOUR + HALF_HOUR,
        midnightUtc - 2 * ONE_HOUR - HALF_HOUR, // 21:30 UTC the evening before
        midnightUtc - ONE_HOUR - HALF_HOUR, // 22:30 UTC
        midnightUtc - HALF_HOUR, // 23:30 UTC
      ];
      for (const now of clocks) {
        const { ymd: today, offsetHours } = israelDateAndOffset(now);
        if (today !== utcYmd(now)) band[offsetHours === 3 ? 'idt' : 'ist'] += 1;
        for (let months = 1; months <= MONTHS_MAX; months++) {
          const start = syncLookbackStart(months, now);
          for (const cap of CAPS) {
            const windows = splitDateRange(start, undefined, cap, now);
            const problems = windowProblems(windows, start, today, longest.get(cap) ?? 0);
            if (windows.length !== Math.ceil(months / cap)) {
              problems.push(`${windows.length} windows`);
            }
            if (problems.length > 0) {
              failures.push(
                `${new Date(now).toISOString()} months ${months} cap ${cap}: ${problems.join(', ')}`
              );
            }
          }
        }
      }
    }
    expect({ count: failures.length, first: failures.slice(0, 5) }).toEqual({
      count: 0,
      first: [],
    });
    // The band was really swept, in both seasons (about 7 and 5 months of each year).
    expect(band.ist).toBeGreaterThan(800);
    expect(band.idt).toBeGreaterThan(1500);
  });

  it("the sweep's own Israel-date oracle reads the instant alone, whatever the host's time zone", () => {
    expect(israelToday(Date.parse('2026-01-14T23:00:00Z'))).toBe('2026-01-15');
    expect(israelToday(Date.parse('2026-07-14T21:30:00Z'))).toBe('2026-07-15');
    expect(israelToday(Date.parse('2026-01-14T21:30:00Z'))).toBe('2026-01-14');
  });
});

// `scripts/fetch-hapoalim.ts`, the Hapoalim fallback CLI, hands the scraper this start bound.
// It used to be UTC midnight (`${date}T00:00:00Z`), 2–3 hours AFTER Israel midnight, which is
// where every scraper stamps a row (the host's local midnight): the first day was dropped, the
// same class `toDate` fixed for the worker (DECISIONS #34, #124).
describe('fallbackFetchStart', () => {
  it('starts at Israel midnight of the given date, in both seasons', () => {
    expect(fallbackFetchStart('2026-05-01').toISOString()).toBe('2026-04-30T21:00:00.000Z'); // IDT
    expect(fallbackFetchStart('2026-01-15').toISOString()).toBe('2026-01-14T22:00:00.000Z'); // IST
  });

  it("with no date, starts at Israel midnight of the app's one-month lookback start", () => {
    // 15:00 IST on 2026-11-27: (11-27 + 1 day) − 1 month = 10-28, standard time since 10-25.
    expect(fallbackFetchStart(undefined, Date.parse('2026-11-27T13:00:00Z')).toISOString()).toBe(
      '2026-10-27T22:00:00.000Z'
    );
    // 00:30 IST on 2026-11-28, before the UTC date change: Israel's today is already 11-28.
    expect(fallbackFetchStart(undefined, Date.parse('2026-11-27T22:30:00Z')).toISOString()).toBe(
      '2026-10-28T22:00:00.000Z'
    );
  });

  it('refuses a date that is not a real YYYY-MM-DD date', () => {
    expect(() => fallbackFetchStart('2026/05/01')).toThrow(/YYYY-MM-DD/);
    expect(() => fallbackFetchStart('2026-02-30')).toThrow(/real YYYY-MM-DD/);
  });
});
