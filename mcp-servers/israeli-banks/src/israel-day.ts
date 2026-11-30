/**
 * Israel wall-clock day bounds — a COPY of `src/sync/calendar.ts`'s `israelDayStartMs`/
 * `israelDayEndMs` (this workspace compiles with `rootDir: ./src` and cannot import across the
 * monorepo; `OP_REF_PATTERN` is copied the same way). Keep the two in step — both carry the
 * same DST-edge test table. ICU owns the DST law; nothing here hand-codes an offset.
 *
 * There is NO automated agreement test asserting this file matches `src/sync/calendar.ts` byte
 * for byte: this workspace is `"type": "module"` while the root is CJS, so ts-jest cannot load
 * `calendar.ts` across that boundary (measured). The mirrored DST-edge test tables in
 * `israel-day.test.ts` / `calendar.test.ts` are the guard instead — keep both in step by hand.
 */
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

// `h23` so midnight reads "00", never "24"; only the part VALUES are read.
const israelParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Israel's UTC offset (ms) in force at `instantMs`: +2h standard, +3h daylight. */
function israelOffsetMs(instantMs: number): number {
  const parts = israelParts.formatToParts(new Date(instantMs));
  const val = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (!part) throw new Error(`israel-day: Intl returned no "${type}" part`);
    return Number(part.value);
  };
  const wallAsUtc = Date.UTC(
    val('year'),
    val('month') - 1,
    val('day'),
    val('hour'),
    val('minute'),
    val('second')
  );
  // Offsets are whole hours; rounding to the minute absorbs the instant's sub-second part.
  return Math.round((wallAsUtc - instantMs) / MINUTE_MS) * MINUTE_MS;
}

function ymdParts(ymd: string): { y: number; m: number; d: number } {
  return { y: Number(ymd.slice(0, 4)), m: Number(ymd.slice(5, 7)), d: Number(ymd.slice(8, 10)) };
}

/** Shape AND realism check (`2026-02-30` is rejected, not rolled over). */
function assertYmd(ymd: string): void {
  if (!YMD_RE.test(ymd)) throw new Error(`israel-day: "${ymd}" is not a YYYY-MM-DD date`);
  const { y, m, d } = ymdParts(ymd);
  if (new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) !== ymd) {
    throw new Error(`israel-day: "${ymd}" is not a real YYYY-MM-DD date`);
  }
}

function wallMidnightAsUtc(ymd: string): number {
  const { y, m, d } = ymdParts(ymd);
  return Date.UTC(y, m - 1, d);
}

/**
 * The instant Israel's calendar day `ymd` begins. Two offset passes: the first reads the offset
 * at `ymd`T00:00Z, which on a DST-switch day is the wrong side of the 02:00 switch; the second
 * reads it at the first candidate, within an hour of true midnight and therefore correct.
 */
export function israelDayStartMs(ymd: string): number {
  assertYmd(ymd);
  const wallAsUtc = wallMidnightAsUtc(ymd);
  const firstGuess = wallAsUtc - israelOffsetMs(wallAsUtc);
  return wallAsUtc - israelOffsetMs(firstGuess);
}

/** The last millisecond of Israel's calendar day `ymd` (the next day's start − 1). */
export function israelDayEndMs(ymd: string): number {
  assertYmd(ymd);
  const nextYmd = new Date(wallMidnightAsUtc(ymd) + DAY_MS).toISOString().slice(0, 10);
  return israelDayStartMs(nextYmd) - 1;
}
