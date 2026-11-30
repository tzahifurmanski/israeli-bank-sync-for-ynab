'use client';

import Link from 'next/link';
import { ArrowRight, Clock } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SessionSummary } from '@/stores/session-store';
import { providerTile, sessionCardStatus } from '@sync/session-card-view';

function timeAgo(dateStr: string): string {
  const diffSec = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function StatusBadge({ session }: { session: SessionSummary }) {
  const status = sessionCardStatus(session);

  // "Closed" is terminal too, but nothing was imported — muted, not a success tint.
  if (status.kind === 'closed') {
    return (
      <span className="rounded-full bg-surface-raised px-2.5 py-1 text-xs font-semibold text-text-secondary">
        {status.label}
      </span>
    );
  }

  // "Imported" is terminal — plain success tint, no live dot.
  if (status.kind === 'imported') {
    return (
      <span className="rounded-full bg-success/12 px-2.5 py-1 text-xs font-semibold text-[color:var(--pos-ink)]">
        {status.label}
      </span>
    );
  }

  // ready (success) vs review (warning). The dot + text label mean the state is
  // never conveyed by colour alone (a11y).
  const tone =
    status.kind === 'ready'
      ? 'bg-success/12 text-[color:var(--pos-ink)]'
      : 'bg-warning/12 text-[color:var(--warn-ink)]';

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold',
        tone
      )}
    >
      <i className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {status.label}
    </span>
  );
}

export function SessionCard({ session }: { session: SessionSummary }) {
  const tile = providerTile(session.provider);
  const blocks = [
    { label: 'New', value: session.stats.new },
    { label: 'Matched', value: session.stats.matched },
    { label: 'Pending', value: session.stats.pendingMatches },
    { label: 'Skipped', value: session.stats.skipped },
  ];

  return (
    <Link href={`/session/${session.id}`} className="group block">
      <div className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)] transition-all hover:-translate-y-0.5 hover:border-input hover:shadow-[var(--sh-2)]">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {/* Decorative monogram — the account name beside it is the accessible label. */}
            <div
              className={cn('mono-tile shrink-0', tile.cls)}
              style={{ width: 42, height: 42, fontSize: 15 }}
              aria-hidden="true"
            >
              {tile.mono}
            </div>
            <div className="min-w-0">
              {/* dir="auto" so Hebrew account names render RTL inside the LTR card. */}
              <p className="truncate text-[15px] font-bold" dir="auto">
                {session.ynabAccountName}
              </p>
              <p className="flex items-center gap-1.5 text-xs text-text-muted">
                <Clock className="size-3" />
                {timeAgo(session.createdAt)}
              </p>
            </div>
          </div>
          <StatusBadge session={session} />
        </div>

        <div className="grid grid-cols-4 gap-2">
          {blocks.map((b) => (
            <div key={b.label} className="rounded-xl bg-surface-raised px-1 py-2 text-center">
              <p className="text-base font-extrabold tabular-nums">{b.value}</p>
              <p className="text-xs text-text-muted">{b.label}</p>
            </div>
          ))}
        </div>

        <div className="mt-4 flex items-center justify-end gap-1 text-sm font-semibold text-primary opacity-0 transition-opacity group-hover:opacity-100">
          Open review <ArrowRight className="size-4" />
        </div>
      </div>
    </Link>
  );
}
