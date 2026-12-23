/**
 * What the dashboard's balance-check buttons do (DECISIONS #168): an account whose stored check is
 * still current is not signed in to again unless the person asks for it. Pure and client-safe; the
 * caller passes the time the states were read, so the buttons and the chips agree.
 */
import { addDaysYmd, israelYmd, ISRAEL_TZ } from '@sync/calendar';
import { isCheckFresh, type ReconcileState } from '@sync/reconcile-check';

export interface BalanceCheckPlan {
  /** The accounts with no current check: never checked, failed, or too old. */
  due: string[];
  /** How many accounts have a current balance, read by a check or a sync. */
  reused: number;
  /**
   * The accounts a check can be offered for: the due and the reused ones. One whose rows wait for
   * review is refused by the server, and one YNAB could not be read for needs only a reload.
   */
  checkable: string[];
  /** The oldest check among the reused ones: every balance on screen is at least this recent. */
  oldestCheckedAt: string | null;
}

export function planBalanceCheck(
  accountIds: readonly string[],
  views: readonly {
    ynabAccountId: string;
    state?: ReconcileState;
    notCompared?: boolean;
    check?: { checkedAt: string } | null;
  }[],
  now: number
): BalanceCheckPlan {
  const viewOf = new Map(views.map((v) => [v.ynabAccountId, v]));
  const due: string[] = [];
  const checkable: string[] = [];
  let oldestCheckedAt: string | null = null;
  for (const id of accountIds) {
    const view = viewOf.get(id);
    if (view?.state === 'waitingReview' || view?.notCompared === true) continue;
    checkable.push(id);
    const checkedAt = view?.check?.checkedAt;
    if (checkedAt === undefined || !isCheckFresh(checkedAt, now)) {
      due.push(id);
    } else if (oldestCheckedAt === null || Date.parse(checkedAt) < Date.parse(oldestCheckedAt)) {
      oldestCheckedAt = checkedAt;
    }
  }
  return { due, reused: checkable.length - due.length, checkable, oldestCheckedAt };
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
