/**
 * The months-to-sync contract shared by the dashboard dropdown (client) and
 * POST /api/sync's validation (server). Lives in its own client-safe module
 * because `sync-jobs.ts` is server-only (child_process, credentials) — without
 * this file the 1–12 range would have to be duplicated on the client, and the
 * two copies could silently drift (Playwright runs the simulated runner, which
 * never POSTs, so no gate would catch it).
 */

export const SYNC_MONTHS_MIN = 1;
// Deliberately larger than any provider's per-request cap (≤6 months): the worker
// splits the lookback into per-provider windows (`maxMonthsForProvider` +
// `splitDateRange`), so 12 months is 2 Hapoalim logins / 4 Isracard requests.
export const SYNC_MONTHS_MAX = 12;

/** "1 month" / "N months" — the one wording for a lookback window. */
export function monthsLabel(n: number): string {
  return n === 1 ? '1 month' : `${n} months`;
}

/** Dropdown options derived from the same bounds the server validates. */
export const MONTHS_OPTIONS = Array.from(
  { length: SYNC_MONTHS_MAX - SYNC_MONTHS_MIN + 1 },
  (_, i) => {
    const n = SYNC_MONTHS_MIN + i;
    return { value: String(n), label: monthsLabel(n) };
  }
);

/**
 * Validate the client-supplied `months` lookback for POST /api/sync. Pure.
 *  - `undefined` → ok with no months (the server default, SYNC_DEFAULT_MONTHS).
 *  - an integer within [SYNC_MONTHS_MIN, SYNC_MONTHS_MAX] → ok with that value.
 *  - anything else (0, 13, 2.5, strings, null) → an error for a 400 response.
 */
export function parseSyncMonths(
  value: unknown
): { ok: true; months?: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SYNC_MONTHS_MIN &&
    value <= SYNC_MONTHS_MAX
  ) {
    return { ok: true, months: value };
  }
  return {
    ok: false,
    error: `months must be an integer between ${SYNC_MONTHS_MIN} and ${SYNC_MONTHS_MAX}`,
  };
}
