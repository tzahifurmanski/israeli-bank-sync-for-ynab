'use client';

import { useRef } from 'react';
import { Search, ArrowUpDown, CheckCheck, HelpCircle } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Progress } from '@/components/ui/progress';
import { useSessionStore, type FilterState, type SortState } from '@/stores/session-store';
import { tabPredicate } from '@sync/review-merge';
import { DetailsInMemoToggle } from './details-in-memo-toggle';

import { ReviewFilters } from './review-filters';

const SORT_OPTIONS: { value: SortState['field']; label: string }[] = [
  { value: 'date', label: 'Date' },
  { value: 'amount', label: 'Amount' },
  { value: 'payee', label: 'Payee' },
  { value: 'status', label: 'Status' },
];

interface TabDef {
  value: FilterState['tab'];
  label: string;
}

// Counted with the same `tabPredicate` the table filters by, so a tab's number can never disagree
// with its rows: "Needs Review" includes every row an AI agent proposed on (DECISIONS #131).
const TABS: TabDef[] = [
  { value: 'all', label: 'All' },
  { value: 'needs-review', label: 'Needs Review' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
];

/** `readOnly`: the session is finished, so "Approve All" is not offered. */
export function FilterBar({
  readOnly = false,
  onOpenShortcuts,
}: {
  readOnly?: boolean;
  onOpenShortcuts?: (() => void) | undefined;
} = {}) {
  const activeSession = useSessionStore((s) => s.activeSession);
  const filter = useSessionStore((s) => s.filter);
  const sort = useSessionStore((s) => s.sort);
  const search = useSessionStore((s) => s.search);
  const setFilter = useSessionStore((s) => s.setFilter);
  const setSort = useSessionStore((s) => s.setSort);
  const setSearch = useSessionStore((s) => s.setSearch);
  const bulkApproveCategorized = useSessionStore((s) => s.bulkApproveCategorized);
  const searchRef = useRef<HTMLInputElement>(null);

  if (!activeSession) return null;

  const allRows = [...activeSession.newTransactions, ...activeSession.pendingUpdates];

  const reviewedCount = allRows.filter((r) => r.reviewStatus !== 'pending').length;
  const totalCount = allRows.length;
  const progressPct = totalCount > 0 ? Math.round((reviewedCount / totalCount) * 100) : 0;

  return (
    <div className="border-b border-border">
      <div className="flex items-center gap-2 px-6 py-2">
        {/* Tab filters */}
        <div className="flex items-center rounded-lg bg-surface-raised p-0.5 gap-0.5">
          {TABS.map((tab) => {
            const count = allRows.filter((r) => tabPredicate(r, tab.value)).length;
            const isActive = filter.tab === tab.value;
            return (
              <button
                key={tab.value}
                onClick={() => setFilter({ tab: tab.value })}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-background text-text-primary shadow-sm'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                {tab.label}
                <span
                  className={`ml-1.5 text-xs tabular-nums ${isActive ? 'text-text-secondary' : 'text-text-muted'}`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Progress pill */}
        <div className="flex items-center gap-2 ml-2 px-3 py-1.5 rounded-full bg-surface-raised">
          <Progress value={progressPct} className="h-1.5 w-16" />
          <span className="text-xs text-text-muted whitespace-nowrap tabular-nums">
            {reviewedCount}/{totalCount}
          </span>
        </div>

        {/* Approve All and memo toggle — not on a finished review */}
        {!readOnly && (
          <>
            <Button
              variant="outline"
              size="sm"
              className="ml-2 h-8 text-xs gap-1.5 text-success border-success/40 hover:bg-success/10 hover:text-success"
              onClick={() => bulkApproveCategorized(activeSession.id)}
            >
              <CheckCheck className="h-3.5 w-3.5" />
              Approve All
            </Button>
            <DetailsInMemoToggle />
          </>
        )}

        <div className="flex-1" />

        {/* Search */}
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-text-muted" />
          <Input
            ref={searchRef}
            placeholder="Search..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8 h-8 w-48 text-sm"
            data-search-input
          />
        </div>

        {/* Sort */}
        <Select
          value={sort.field}
          onValueChange={(value) =>
            setSort({ ...sort, field: value as SortState['field'], direction: sort.direction })
          }
        >
          <SelectTrigger className="w-24 h-8 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() =>
            setSort({
              ...sort,
              field: sort.field,
              direction: sort.direction === 'asc' ? 'desc' : 'asc',
            })
          }
          aria-label={sort.direction === 'asc' ? 'Sort ascending' : 'Sort descending'}
          title={sort.direction === 'asc' ? 'Ascending' : 'Descending'}
        >
          <ArrowUpDown className="h-3.5 w-3.5" />
        </Button>

        {onOpenShortcuts && (
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onOpenShortcuts}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
      <ReviewFilters />
    </div>
  );
}
