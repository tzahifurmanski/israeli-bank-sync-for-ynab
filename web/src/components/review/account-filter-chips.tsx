'use client';

import { cn } from '@/lib/utils';
import { MonoTile } from '@/components/shared/provider-tile';
import type { AccountSummary } from '@sync/review-merge';

/**
 * Account filter chips (README §"Review & triage"). One "All accounts" chip plus
 * one per account in scope (provider monogram + name + row count) → `onSelect`.
 * Counts come from the UNFILTERED merge so they stay stable as chips toggle.
 * Renders nothing for a single account (no point filtering one account).
 */
interface AccountFilterChipsProps {
  summaries: AccountSummary[];
  accountFilter: string | null;
  onSelect: (accountId: string | null) => void;
}

export function AccountFilterChips({
  summaries,
  accountFilter,
  onSelect,
}: AccountFilterChipsProps) {
  if (summaries.length <= 1) return null;

  const total = summaries.reduce((sum, s) => sum + s.count, 0);

  const chip = (active: boolean) =>
    cn(
      'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors',
      active
        ? 'border-primary/40 bg-primary/10 text-[color:var(--brand-ink)]'
        : 'border-border bg-surface text-text-secondary hover:text-text-primary'
    );

  return (
    <div className="flex flex-wrap items-center gap-2 px-6 py-2">
      <button className={chip(accountFilter === null)} onClick={() => onSelect(null)}>
        All accounts
        <span className="text-xs tabular-nums text-text-muted">{total}</span>
      </button>

      {summaries.map((s) => (
        <button
          key={s.ynabAccountId}
          className={chip(accountFilter === s.ynabAccountId)}
          onClick={() => onSelect(s.ynabAccountId)}
        >
          {s.provider && <MonoTile provider={s.provider} size={18} />}
          <span dir="auto" className="max-w-[160px] truncate">
            {s.accountName}
          </span>
          <span className="text-xs tabular-nums text-text-muted">{s.count}</span>
        </button>
      ))}
    </div>
  );
}
