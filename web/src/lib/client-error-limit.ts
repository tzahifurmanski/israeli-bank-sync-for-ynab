/** How many error reports the server takes a minute, from every page together. */
export const MAX_REPORTS_PER_MINUTE = 30;

const KEY = '__ynabSyncClientErrorSlots';

interface Slots {
  startedAt: number;
  taken: number;
}

/** Whether one more report may be taken now. On `globalThis`: one count for every bundle. */
export function takeReportSlot(now = Date.now()): boolean {
  const g = globalThis as typeof globalThis & { [KEY]?: Slots };
  let slots = g[KEY];
  // A clock set back starts a new minute too, or no report would pass until it caught up.
  if (!slots || now - slots.startedAt >= 60_000 || now < slots.startedAt) {
    slots = g[KEY] = { startedAt: now, taken: 0 };
  }
  if (slots.taken >= MAX_REPORTS_PER_MINUTE) return false;
  slots.taken++;
  return true;
}

/** Tests only: start a new minute. */
export function __resetReportSlotsForTests(): void {
  delete (globalThis as typeof globalThis & { [KEY]?: Slots })[KEY];
}
