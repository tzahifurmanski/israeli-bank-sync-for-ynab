/**
 * Pure date-window chunking for the real bank-sync pipeline.
 *
 * `israeli-bank-scrapers` requests spanning more than ~6 months FAIL, and Isracard
 * IP-blocks for *days* if abused — so any historical range must be split into
 * ordered, contiguous windows no longer than `maxMonths` (default 4; callers use
 * ≤3 for Isracard), with the end clamped to today.
 *
 * Framework-free and dependency-free (no fs / fetch). The clock is INJECTED
 * (`now`, ms epoch) so the Jest runner (`npm run test:sync`) tests it
 * deterministically — mirroring the injected-clock pattern in `dashboard-view.ts`.
 *
 * All dates are YYYY-MM-DD strings (the format used throughout `src/sync`). Day math is done
 * at **noon UTC** on `calendar.ts`'s shared `toUtcNoon`/`utcYmd` (the copies this file once
 * carried were unified there). "Today" is ISRAEL's calendar date of `now` (`israelYmd`), for
 * the today-clamp and `syncLookbackStart` alike: the banks' dates and the worker's window
 * bounds (`toDate`) are Israel wall-clock, and the two must read the same clock (DECISIONS
 * #124).
 */

import { israelDayStartMs, israelYmd, toUtcNoon, utcYmd, ymdProblem } from './calendar.js';

export interface DateWindow {
  /** inclusive window start, YYYY-MM-DD */
  start: string;
  /** inclusive window end, YYYY-MM-DD */
  end: string;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Providers on Isracard's platform, which share its days-long IP block. */
export const ISRACARD_FAMILY: ReadonlySet<string> = new Set(['isracard', 'amex']);

const ISRACARD_MAX_MONTHS = 3; // Isracard 429-blocks for days — keep windows small
const HAPOALIM_MAX_MONTHS = 6; // each window pops a visible-browser login — fewer windows, fewer logins
const DEFAULT_MAX_MONTHS = 4;
// A OneZero login uses up its long-term OTP token (measured 2026-09-30: at months=6,
// window 1 fetched and window 2's login was refused as an expired token). OneZero is a
// cursor-paginated API with no observed range cap, so every lookback the dropdown offers
// (1–12, `sync-months.ts`) is ONE window = one login.
const ONEZERO_MAX_MONTHS = 12;

/** Per-provider cap on months per fetch window (see `splitDateRange`). Lives beside the splitter it parameterises. */
export function maxMonthsForProvider(provider: string): number {
  if (ISRACARD_FAMILY.has(provider)) return ISRACARD_MAX_MONTHS;
  if (provider === 'hapoalim') return HAPOALIM_MAX_MONTHS;
  if (provider === 'oneZero') return ONEZERO_MAX_MONTHS;
  return DEFAULT_MAX_MONTHS;
}

/**
 * Validate a YYYY-MM-DD string and return its noon-UTC epoch. Rejects both
 * wrong-shape input ("2026/01/01") and well-shaped-but-unreal dates ("2026-13-40")
 * via `calendar.ts`'s shared `ymdProblem` classifier.
 */
function parseYmd(label: string, ymd: string): number {
  const problem = ymdProblem(ymd);
  if (problem === 'shape') {
    throw new Error(`splitDateRange: ${label} "${ymd}" must be a YYYY-MM-DD date`);
  }
  if (problem === 'unreal') {
    throw new Error(`splitDateRange: ${label} "${ymd}" is not a real YYYY-MM-DD date`);
  }
  return toUtcNoon(ymd);
}

/** Add `n` whole days to a noon-UTC epoch. */
function addDays(ts: number, n: number): number {
  return ts + n * ONE_DAY_MS;
}

/**
 * Add `n` calendar months, clamping to the target month's last day (so
 * Jan 31 + 1 month = Feb 28/29, never an overflow into March).
 */
function addMonths(ts: number, n: number): number {
  const dt = new Date(ts);
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth();
  const d = dt.getUTCDate();
  const total = m + n;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0, 12)).getUTCDate(); // day 0 of next month
  return Date.UTC(ny, nm, Math.min(d, lastDay), 12);
}

/**
 * True when an explicit window exceeds `maxMonths` (allowing up to 3 days for a
 * month-end-clamped anchor window from `splitDateRange`, DECISIONS #82).
 */
export function windowExceedsMaxMonths(w: DateWindow, maxMonths: number): boolean {
  const startTs = parseYmd('start', w.start);
  const endTs = parseYmd('end', w.end);
  return endTs > addMonths(startTs, maxMonths) + 3 * ONE_DAY_MS;
}

/**
 * Split `[start, end]` into ordered, contiguous windows of at most `maxMonths`
 * each (no gaps, no overlaps; window N+1 starts the day after window N ends).
 *
 * - Every window is anchored to the ORIGINAL `start`: window k (from 0) runs from
 *   `start + k·maxMonths` to the day before `start + (k+1)·maxMonths`, month-end
 *   clamped (DECISIONS #82). So a span of n whole months is exactly
 *   ceil(n / maxMonths) windows, whatever day `start` falls on. A window whose start
 *   was clamped (Oct 31 + 6 months = Apr 30) runs to the anchor's next step
 *   (Oct 30), a day or three past its own start + `maxMonths`, but never longer
 *   than the longest real span of `maxMonths` calendar months (184 days for 6).
 *   Chaining from the previous window's clamped end instead drifted a 29th–31st
 *   start earlier with each short month and left a one-day sliver window: one more
 *   bank login (a Hapoalim SMS login, a 429-risky Isracard request).
 * - `end` defaults to today and is clamped to today (future ends are not allowed;
 *   the scraper/YNAB reject future dates). Today is Israel's date of `now`, so between
 *   Israel midnight and the UTC date change (00:00–02:00 IST, 00:00–03:00 IDT) the last
 *   window already ends on the new Israel day and the rows posted since midnight are
 *   fetched in this run (DECISIONS #124).
 * - Returns `[]` when `start` is after the effective end (incl. a future `start`).
 * - `now` (ms epoch) is injected for deterministic tests; production callers may
 *   omit it (defaults to the wall clock).
 *
 * @throws if `start`/`end` are not valid YYYY-MM-DD dates, or `maxMonths < 1`.
 */
export function splitDateRange(
  start: string,
  end?: string,
  maxMonths = 4,
  now: number = Date.now()
): DateWindow[] {
  if (maxMonths < 1) {
    throw new Error(`splitDateRange: maxMonths must be >= 1 (got ${maxMonths})`);
  }
  const startTs = parseYmd('start', start);
  const todayTs = toUtcNoon(israelYmd(now));
  let endTs = end === undefined ? todayTs : parseYmd('end', end);
  if (endTs > todayTs) endTs = todayTs; // clamp a future / default end down to today

  if (startTs > endTs) return [];

  const windows: DateWindow[] = [];
  let curTs = startTs;
  for (let k = 0; curTs <= endTs; k++) {
    // Anchored to the ORIGINAL start, never to the previous window's end (see the JSDoc).
    const nextStartTs = addMonths(startTs, (k + 1) * maxMonths);
    const winEndTs = Math.min(addDays(nextStartTs, -1), endTs);
    windows.push({ start: utcYmd(curTs), end: utcYmd(winEndTs) });
    curTs = nextStartTs;
  }
  return windows;
}

/**
 * The sync lookback start for an `n`-month sync: (today + 1 day) − n months, i.e. "n months
 * back, EXCLUSIVE", end-aligned with `splitDateRange`. A window spans start + cap months − 1
 * day, so at `n === cap` its end is ((today + 1) − n months) + n months − 1 day = today: ONE
 * window. With every window anchored to this start, n months is exactly ceil(n / cap)
 * windows, one bank login each (DECISIONS #82; swept in `sync-windows.test.ts`).
 *
 * - The ORDER matters: add the day BEFORE subtracting the months. Months-first puts the start
 *   on the 29th–31st on clamp edges (today = 2026-11-30, n = 6 → 05-31; + 6 months clamps
 *   to 11-30, the window ends 11-29 and a sliver follows). Day-first starts from today + 1, a
 *   real date, and month overflow (Mar 31 − 1 month → "Feb 31" → Mar 3, as `Date.UTC` rolls
 *   it) only ever moves the start LATER.
 * - Today is Israel's date of `now` (`israelYmd`), the same today `splitDateRange` clamps to,
 *   and the rest is pure `YYYY-MM-DD` arithmetic (`Date.UTC` on the date's own fields), which
 *   reads no host time zone and no time of day. The two MUST read one clock: between Israel
 *   midnight and the UTC date change, an Israel clamp under a UTC start ends the n = cap
 *   window on yesterday and adds a one-day sliver window for today (a second bank login),
 *   and a UTC clamp under an Israel start ends the fetch on yesterday (DECISIONS #124). The
 *   function once did host-local `setDate`/`setMonth` with a UTC read, which moved the start
 *   a day early across a daylight-saving change (DECISIONS #82).
 *
 * `now` (ms epoch) is injected for tests; production callers omit it.
 */
export function syncLookbackStart(n: number, now: number = Date.now()): string {
  const tomorrow = toUtcNoon(israelYmd(now)) + ONE_DAY_MS;
  const t = new Date(tomorrow);
  return utcYmd(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - n, t.getUTCDate(), 12));
}

/**
 * The start bound the fallback fetch CLI (`scripts/fetch-hapoalim.ts`) hands the scraper: the
 * instant Israel's day `startYmd` begins, or, with no date, Israel midnight of the app's own
 * one-month lookback start (`syncLookbackStart(1, now)`). Every scraper stamps a row at the
 * host's local midnight and filters on that instant, so a UTC-midnight start (2–3 hours after
 * Israel midnight) dropped the first day, as `toDate` once did for the worker (DECISIONS #34,
 * #124).
 *
 * @throws if `startYmd` is not a real YYYY-MM-DD date.
 */
export function fallbackFetchStart(startYmd: string | undefined, now: number = Date.now()): Date {
  return new Date(israelDayStartMs(startYmd ?? syncLookbackStart(1, now)));
}

/**
 * One-line, secrets-free summary of the fetch windows for a provider — for the
 * server-side sync diagnostic log (stderr). Lets a real run *demonstrate* the
 * ≤6-month windowing (DoD §7 "verify ≤6-month windowing in logs"): it names the
 * provider, the window count, the per-window cap, and each window's bounds.
 *
 * Pure (no clock / no I/O) so it is unit-tested deterministically. Contains only
 * the provider label and YYYY-MM-DD dates — never credentials.
 */
export function formatWindowLog(
  provider: string,
  windows: DateWindow[],
  maxMonths: number
): string {
  const n = windows.length;
  const head = `[sync] ${provider}: ${n} ${n === 1 ? 'window' : 'windows'} (<=${maxMonths}mo)`;
  if (n === 0) return head;
  return `${head} ${windows.map((w) => `${w.start}..${w.end}`).join(', ')}`;
}
