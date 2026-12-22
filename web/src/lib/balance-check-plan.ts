/**
 * What the dashboard's balance-check buttons do (DECISIONS #168): an account whose stored check is
 * still current is not signed in to again unless the person asks for it. Pure and client-safe; the
 * caller passes the time the states were read, so the buttons and the chips agree.
 */
import { addDaysYmd, israelYmd, ISRAEL_TZ } from '@sync/calendar';
import { isCheckFresh } from '@sync/reconcile-check';

export interface BalanceCheckPlan {
  /** The accounts with no current check: never checked, failed, or too old. */
  due: string[];
  /** How many accounts have a current check. */
  reused: number;
  /** The oldest check among the reused ones: every balance on screen is at least this recent. */
  oldestCheckedAt: string | null;
}

export function planBalanceCheck(
  accountIds: readonly string[],
  views: readonly {
    ynabAccountId: string;
    check?: { checkedAt: string } | null;
  }[],
  now: number
): BalanceCheckPlan {
  const checkedAtOf = new Map(views.map((v) => [v.ynabAccountId, v.check?.checkedAt]));
  const due: string[] = [];
  let oldestCheckedAt: string | null = null;
  for (const id of accountIds) {
    const checkedAt = checkedAtOf.get(id);
    if (checkedAt === undefined || !isCheckFresh(checkedAt, now)) {
      due.push(id);
    } else if (oldestCheckedAt === null || Date.parse(checkedAt) < Date.parse(oldestCheckedAt)) {
      oldestCheckedAt = checkedAt;
    }
  }
  return { due, reused: accountIds.length - due.length, oldestCheckedAt };
}

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: ISRAEL_TZ,
  hour: '2-digit',
  minute: '2-digit',
});

/** `today at 13:53`, `yesterday at 20:02`: a current check's time, in Israel. */
export function checkedAtLabel(checkedAt: string, now: number): string {
  const at = Date.parse(checkedAt);
  const day = israelYmd(at);
  const today = israelYmd(now);
  const name = day === today ? 'today' : day === addDaysYmd(today, -1) ? 'yesterday' : `on ${day}`;
  return `${name} at ${CLOCK.format(at)}`;
}
