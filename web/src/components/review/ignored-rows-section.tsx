'use client';

import { Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SectionHeader } from './section-header';
import { DUPLICATE_IMPORT_ID_NOTE, formatReviewDate } from '@sync/review-table-view';
import { formatAmount } from '@sync/money-format';
import { toMilliunits } from '@sync/milliunits';
import type { IgnoredRow } from '@sync/types';

/** One ignored row plus where it lives (its session, and on `/review` its account). */
export interface IgnoredRowItem {
  sessionId: string;
  /** Shown on the multi-account review, where rows from several accounts share the list. */
  accountName?: string;
  entry: IgnoredRow;
}

interface IgnoredRowsSectionProps {
  items: IgnoredRowItem[];
  onRestore: (sessionId: string, rowId: string) => void;
  /** The session is finished: Un-ignore only releases the ignore, and the next sync offers the
   *  row, so its button says that instead of "back into review". */
  finished?: boolean;
}

/**
 * The collapsed "Ignored (N)" group under the review tables: rows the user Skipped in an earlier
 * finished review, which the sync held out of review (Skip = Ignore). Nothing is buried silently —
 * each row is listed with an Un-ignore that puts it back into review.
 */
export function IgnoredRowsSection({
  items,
  onRestore,
  finished = false,
}: IgnoredRowsSectionProps) {
  if (items.length === 0) return null;

  return (
    <div className="mt-4 border-t border-border">
      <SectionHeader title="Ignored" count={items.length} defaultOpen={false}>
        <ul className="divide-y divide-border">
          {items.map(({ sessionId, accountName, entry }) => {
            const { row } = entry;
            const amount = formatAmount(toMilliunits(row.provider.amount));
            return (
              <li
                key={`${sessionId}::${row.rowId}`}
                className="flex items-center gap-4 px-6 py-2 text-sm text-text-secondary"
              >
                <span className="w-12 shrink-0 font-mono tabular-nums">
                  {formatReviewDate(row.provider.date)}
                </span>
                <span className="w-28 shrink-0 text-right font-mono tabular-nums" dir="ltr">
                  {amount.text}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-text-primary">{row.payeeName}</span>
                  <span className="block truncate text-xs text-text-muted">
                    {row.provider.description}
                  </span>
                  {/* Not the user's Ignore: the import recorded it, so say why. */}
                  {entry.reason === 'duplicate_import_id' && (
                    <span className="block text-xs text-warning">{DUPLICATE_IMPORT_ID_NOTE}</span>
                  )}
                </span>
                {accountName && (
                  <span className="shrink-0 text-xs text-text-muted">{accountName}</span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Un-ignore ${row.payeeName}`}
                  title={
                    finished
                      ? 'Release the ignore: the next sync offers this row again'
                      : 'Put this row back into review'
                  }
                  onClick={() => onRestore(sessionId, row.rowId)}
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  Un-ignore
                </Button>
              </li>
            );
          })}
        </ul>
      </SectionHeader>
    </div>
  );
}
