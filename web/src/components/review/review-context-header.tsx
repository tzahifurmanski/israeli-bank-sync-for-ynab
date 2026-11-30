'use client';

import { ArrowLeft } from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import { MonoTile } from '@/components/shared/provider-tile';
import { cn } from '@/lib/utils';
import type { AccountSummary } from '@sync/review-merge';
import { REVIEW_MAX_WIDTH } from './review-layout';

/**
 * Sticky context header for the multi-account review (README §"Review & triage").
 * Pure/presentational — the page computes the scope totals so this stays trivially
 * testable. `total` / `accounts` describe the full scope (not the current tab),
 * so the "N transactions · M accounts" line is stable as the user filters.
 * With exactly one account in scope there are no filter chips to name it, so the
 * page passes `account` and the title becomes that account instead of "1 account".
 */
interface ReviewContextHeaderProps {
  /** Total rows across the whole review scope (new + pending, unfiltered). */
  total: number;
  /** Distinct accounts in scope (drives "M accounts"). */
  accounts: number;
  /** Rows already triaged (reviewStatus !== 'pending'), for the % bar. */
  reviewed: number;
  /** The one account in scope — set only for a single-account review. */
  account?: Pick<AccountSummary, 'accountName' | 'provider'> | undefined;
  onBack: () => void;
}

export function ReviewContextHeader({
  total,
  accounts,
  reviewed,
  account,
  onBack,
}: ReviewContextHeaderProps) {
  const transactions = `${total} transaction${total === 1 ? '' : 's'}`;
  const pct = total > 0 ? Math.round((reviewed / total) * 100) : 0;

  return (
    <header className="sticky top-0 z-40 border-b border-border bg-surface/80 backdrop-blur supports-[backdrop-filter]:bg-surface/60">
      <div className={`${REVIEW_MAX_WIDTH} mx-auto flex items-center gap-4 px-6 py-3`}>
        <button
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary transition-colors"
          aria-label="Back to dashboard"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>

        <h1
          className={cn(
            'text-lg font-bold tracking-tight',
            account && 'flex min-w-0 items-center gap-2'
          )}
          dir="ltr"
        >
          {account ? (
            <>
              {account.provider && <MonoTile provider={account.provider} size={22} />}
              <span dir="auto" className="max-w-[360px] truncate">
                {account.accountName}
              </span>
              <span className="whitespace-nowrap text-sm font-normal text-text-muted">
                · {transactions}
              </span>
            </>
          ) : (
            <>
              {transactions}
              <span className="mx-2 text-text-muted">·</span>
              {accounts} account{accounts === 1 ? '' : 's'}
            </>
          )}
        </h1>

        <div className="ml-auto flex items-center gap-2">
          <Progress value={pct} className="h-1.5 w-28" />
          <span className="text-xs text-text-muted whitespace-nowrap tabular-nums">
            {reviewed}/{total} reviewed
          </span>
        </div>
      </div>
    </header>
  );
}
