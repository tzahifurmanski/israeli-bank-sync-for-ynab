/**
 * The dashboard's greeting follows the reader's local time of day. The hour is the browser's: the
 * server renders neutral text (`NEUTRAL_GREETING`) because it has no idea what time it is where
 * the reader sits, and a server-rendered "Good morning" at 3 pm is exactly the bug this fixes.
 */

/** Shown on the server and during hydration, before the browser's clock is read. */
export const NEUTRAL_GREETING = 'Hello';

/**
 * Morning is 05:00 to 11:59, afternoon 12:00 to 17:59, and everything else (18:00 to 04:59, so
 * a late-night visit too) is evening. `hour` is a local hour, 0 to 23.
 */
export function greetingForHour(hour: number): string {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return NEUTRAL_GREETING;
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  return 'Good evening';
}

/** The greeting for a moment, in the local time of the machine running this code. */
export function greetingForDate(date: Date): string {
  return greetingForHour(date.getHours());
}
