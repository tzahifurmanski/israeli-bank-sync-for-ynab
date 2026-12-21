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

/** The chip's words and colour for one state. The one place the copy lives. */
export function reconcileChipFor(
  state: ReconcileState,
  differenceMilli: number | null,
  reconciledAt?: string | null
): { text: string; tone: Tone } {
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
    case 'stale':
      return { text: 'Check is over an hour old', tone: 'neutral' };
    case 'notChecked':
      return { text: 'Not checked', tone: 'neutral' };
  }
}

/** One account's chip. With `href` it links to the account's reconcile page. */
export function ReconcileChip({
  state,
  differenceMilli,
  reconciledAt,
  href,
  accountName,
}: {
  state: ReconcileState;
  differenceMilli: number | null;
  reconciledAt?: string | null;
  href?: string;
  /** Names the account in a link's accessible name, so a screen reader can tell the chips apart. */
  accountName?: string;
}) {
  const { text, tone } = reconcileChipFor(state, differenceMilli, reconciledAt);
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
