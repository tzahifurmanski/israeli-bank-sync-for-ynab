import Link from 'next/link';
import { cn } from '@/lib/utils';
import { formatShekels } from '@sync/money-format';
import type { ReconcileState } from '@sync/reconcile-check';

/** What a chip needs of one account's reconciliation view (a slice of `ReconcileAccountView`). */
export interface ReconcileChipData {
  ynabAccountId: string;
  state: ReconcileState;
  differenceMilli: number | null;
  reconciledAt?: string | null;
  /** A bill account: the Israel date (YYYY-MM-DD) of the bill the state is about; else null. */
  billingDate?: string | null;
  /** How many card payments the bill waits for to be cleared (decision 0163). */
  paymentsToClear?: number;
  /** A sync read the balance and YNAB could not be read to compare it: no check is due for it. */
  notCompared?: boolean;
}

type Tone = 'pos' | 'warn' | 'neutral';

const TONE: Record<Tone, string> = {
  pos: 'bg-success/12 text-[color:var(--pos-ink)]',
  warn: 'bg-warning/12 text-[color:var(--warn-ink)]',
  neutral: 'bg-surface-raised text-text-secondary',
};

const RECONCILED_DAY = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Jerusalem',
});

/** A bill's billing date (YYYY-MM-DD) as `12 Dec`, or null when it does not read as a date. */
export function billDayLabel(billingDate: string): string | null {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(billingDate) ? Date.parse(billingDate) : Number.NaN;
  return Number.isNaN(at) ? null : RECONCILED_DAY.format(at);
}

/** The chip's words and colour for one state. The one place the copy lives. */
export function reconcileChipFor(
  state: ReconcileState,
  differenceMilli: number | null,
  reconciledAt?: string | null,
  billingDate?: string | null,
  paymentsToClear = 0,
  notCompared = false
): { text: string; tone: Tone } {
  const bill = billingDate ? billDayLabel(billingDate) : null;
  if (bill !== null) {
    switch (state) {
      case 'reconciled':
        return { text: `Reconciled to the ${bill} bill`, tone: 'pos' };
      case 'matches':
        return {
          text:
            paymentsToClear > 0
              ? `Matches the ${bill} bill once its payment is cleared`
              : `Matches the ${bill} bill`,
          tone: 'pos',
        };
      case 'mismatch':
        return {
          text: `Off by ${formatShekels(Math.abs(differenceMilli ?? 0))} from the ${bill} bill`,
          tone: 'warn',
        };
      default:
        break;
    }
  }
  switch (state) {
    case 'reconciled': {
      const at = reconciledAt ? Date.parse(reconciledAt) : Number.NaN;
      return {
        text: Number.isNaN(at) ? 'Reconciled' : `Reconciled ${RECONCILED_DAY.format(at)}`,
        tone: 'pos',
      };
    }
    case 'matches':
      return { text: 'Matches', tone: 'pos' };
    case 'mismatch':
      return {
        text: `Off by ${formatShekels(Math.abs(differenceMilli ?? 0))}`,
        tone: 'warn',
      };
    case 'noBalance':
      return { text: 'No balance from provider', tone: 'neutral' };
    case 'waitingReview':
      return { text: 'Import its rows first', tone: 'neutral' };
    case 'stale':
      return { text: 'Check is over a day old', tone: 'neutral' };
    case 'notChecked':
      return { text: notCompared ? 'Not compared yet' : 'Not checked', tone: 'neutral' };
  }
}

/** One account's chip. With `href` it links to the account's reconcile page. */
export function ReconcileChip({
  state,
  differenceMilli,
  reconciledAt,
  billingDate,
  paymentsToClear = 0,
  notCompared = false,
  href,
  accountName,
}: {
  state: ReconcileState;
  differenceMilli: number | null;
  reconciledAt?: string | null;
  billingDate?: string | null;
  /** How many card payments the bill waits for to be cleared. */
  paymentsToClear?: number;
  /** A sync read the balance and YNAB could not be read to compare it. */
  notCompared?: boolean;
  href?: string;
  /** Names the account in a link's accessible name, so a screen reader can tell the chips apart. */
  accountName?: string;
}) {
  const { text, tone } = reconcileChipFor(
    state,
    differenceMilli,
    reconciledAt,
    billingDate,
    paymentsToClear,
    notCompared
  );
  const className = cn(
    'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold',
    TONE[tone],
    href && 'transition hover:brightness-95'
  );
  return href ? (
    <Link
      href={href}
      dir="ltr"
      className={className}
      {...(accountName ? { 'aria-label': `${accountName}: ${text}` } : {})}
    >
      {text}
    </Link>
  ) : (
    <span dir="ltr" className={className}>
      {text}
    </span>
  );
}
