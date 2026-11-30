/**
 * Pure calendar helpers — no `node:` imports, no `process.env` (`matcher.ts` imports this and
 * reaches client bundles; alias in `web/next.config.ts`).
 *
 * Two families:
 * 1. `YYYY-MM-DD` ARITHMETIC anchored at NOON UTC via `Date.UTC` (`addDaysYmd`, `ymdWindow`,
 *    and the `toUtcNoon`/`utcYmd` primitives `sync-windows.ts` shares), so a DST transition or a
 *    host in any timezone can never shift a day boundary.
 * 2. ISRAEL WALL-CLOCK conversion (`israelYmd`, `israelDayStartMs`, `israelDayEndMs`) via
 *    `Intl.DateTimeFormat` in `Asia/Jerusalem` — ICU owns the DST law (Friday before the last
 *    Sunday of March 02:00→03:00; last Sunday of October 02:00→01:00), nothing here hand-codes an
 *    offset. Every date the pipeline derives from an INSTANT goes through this family: the
 *    scrapers stamp rows with the scraping host's local midnight, so only a real zone conversion
 *    recovers the bank's calendar date in both seasons.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** Shape a `YYYY-MM-DD` string must match (does not by itself prove the date is real). */
export const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Split a `YYYY-MM-DD` string into its numeric parts. Assumes the shape already matched `YMD_RE`. */
function ymdParts(ymd: string): { y: number; m: number; d: number } {
  return { y: Number(ymd.slice(0, 4)), m: Number(ymd.slice(5, 7)), d: Number(ymd.slice(8, 10)) };
}

/** `ymd` → ms epoch at NOON UTC (the DST-safe anchor for day arithmetic). Assumes valid input. */
export function toUtcNoon(ymd: string): number {
  const { y, m, d } = ymdParts(ymd);
  return Date.UTC(y, m - 1, d, 12);
}

/** ms epoch → the UTC calendar date `YYYY-MM-DD` (stable for noon-anchored instants). */
export function utcYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `ymd` shifted by `days` (negative = earlier). */
export function addDaysYmd(ymd: string, days: number): string {
  return utcYmd(toUtcNoon(ymd) + days * DAY_MS);
}

/** `[ymd − days … ymd + days]`, 2·days+1 consecutive dates. */
export function ymdWindow(ymd: string, days: number): string[] {
  const out: string[] = [];
  for (let offset = -days; offset <= days; offset++) out.push(addDaysYmd(ymd, offset));
  return out;
}

// ---------------------------------------------------------------------------
// Israel wall-clock
// ---------------------------------------------------------------------------

/** IANA zone the banks' calendar dates live in. */
export const ISRAEL_TZ = 'Asia/Jerusalem';

// `h23` so midnight reads "00", never "24"; `en-US` because the part VALUES are locale-free digits
// and only the parts are read (never the joined string).
const israelParts = new Intl.DateTimeFormat('en-US', {
  timeZone: ISRAEL_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

interface WallClock {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  s: number;
}

function israelWallClock(instantMs: number): WallClock {
  const parts = israelParts.formatToParts(new Date(instantMs));
  const val = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (!part) throw new Error(`calendar: Intl returned no "${type}" part`);
    return Number(part.value);
  };
  return {
    y: val('year'),
    m: val('month'),
    d: val('day'),
    h: val('hour'),
    min: val('minute'),
    s: val('second'),
  };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** The Israel calendar date (`YYYY-MM-DD`) of an instant (ms epoch). */
export function israelYmd(instantMs: number): string {
  if (!Number.isFinite(instantMs)) throw new Error(`calendar: invalid instant ${instantMs}`);
  const { y, m, d } = israelWallClock(instantMs);
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** Israel's UTC offset (ms) in force at `instantMs`: +2h standard, +3h daylight. */
function israelOffsetMs(instantMs: number): number {
  const { y, m, d, h, min, s } = israelWallClock(instantMs);
  const wallAsUtc = Date.UTC(y, m - 1, d, h, min, s);
  // Offsets are whole hours; rounding to the minute absorbs the instant's sub-second part.
  return Math.round((wallAsUtc - instantMs) / MINUTE_MS) * MINUTE_MS;
}

/**
 * Why `ymd` is not a real `YYYY-MM-DD` calendar date — `'shape'` (wrong format), `'unreal'`
 * (well-formed but impossible, e.g. `2026-02-30`, which `Date.UTC` would silently roll over) —
 * or `null` when it is one. Shared by every validator in `src/sync` so the two checks never drift.
 */
export function ymdProblem(ymd: string): 'shape' | 'unreal' | null {
  if (!YMD_RE.test(ymd)) return 'shape';
  return utcYmd(toUtcNoon(ymd)) === ymd ? null : 'unreal';
}

/**
 * Validate a `YYYY-MM-DD` string: shape first, then a round-trip realism check (rejects a
 * well-shaped but rolled-over date like `2026-02-30` or `2026-13-01`), mirroring
 * `sync-windows.ts`'s `parseYmd` (both now delegate to `ymdProblem`).
 */
function assertYmd(ymd: string): void {
  const problem = ymdProblem(ymd);
  if (problem === 'shape') throw new Error(`calendar: "${ymd}" is not a YYYY-MM-DD date`);
  if (problem === 'unreal') throw new Error(`calendar: "${ymd}" is not a real YYYY-MM-DD date`);
}

/**
 * The instant Israel's calendar day `ymd` BEGINS (00:00 wall-clock), as ms epoch.
 *
 * Two passes. The first reads the offset at "the wall-clock read as UTC" (`ymd`T00:00Z), which on
 * a DST-switch day is the wrong side of the switch — 2026-03-27T00:00Z is already 03:00 IDT, so
 * one pass would put midnight an hour early. The second pass reads the offset at the first
 * candidate, which is within an hour of the true midnight and therefore on the right side
 * (Israel switches at 02:00, never within an hour of midnight). The DST-END day works the same way
 * in the opposite direction: on 2026-10-25 (02:00→01:00) the first pass reads +2h at
 * 10-25T00:00Z and lands an hour LATE; the second pass reads +3h at that candidate and corrects it.
 */
export function israelDayStartMs(ymd: string): number {
  assertYmd(ymd);
  const { y, m, d } = ymdParts(ymd);
  const wallAsUtc = Date.UTC(y, m - 1, d);
  const firstGuess = wallAsUtc - israelOffsetMs(wallAsUtc);
  return wallAsUtc - israelOffsetMs(firstGuess);
}

/**
 * The LAST millisecond of Israel's calendar day `ymd` — the next day's start − 1 ms, so a
 * 23-hour (DST-start) or 25-hour (DST-end) day is right by construction.
 */
export function israelDayEndMs(ymd: string): number {
  assertYmd(ymd);
  return israelDayStartMs(addDaysYmd(ymd, 1)) - 1;
}
