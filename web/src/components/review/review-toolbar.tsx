'use client';

import { useEffect, useRef } from 'react';
import { Search, ArrowUpDown, CheckCheck } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useSessionStore, type FilterState, type SortState } from '@/stores/session-store';

const SORT_OPTIONS: { value: SortState['field']; label: string }[] = [
  { value: 'date', label: 'Date' },
  { value: 'amount', label: 'Amount' },
  { value: 'payee', label: 'Payee' },
  { value: 'status', label: 'Status' },
];

const TABS: { value: FilterState['tab']; label: string; key: keyof ReviewTabCounts }[] = [
  { value: 'all', label: 'All', key: 'all' },
  { value: 'needs-review', label: 'Needs Review', key: 'needsReview' },
  { value: 'approved', label: 'Approved', key: 'approved' },
];

export interface ReviewTabCounts {
  all: number;
  needsReview: number;
  approved: number;
}

/**
 * Multi-account review toolbar (README §"Review & triage"): segmented tabs +
 * "Approve high-confidence" + search + sort. Tab counts are computed by the page
 * over the account-filtered, tab/search-independent scope so they stay stable.
 */
interface ReviewToolbarProps {
  counts: ReviewTabCounts;
}

export function ReviewToolbar({ counts }: ReviewToolbarProps) {
  const filter = useSessionStore((s) => s.filter);
  const sort = useSessionStore((s) => s.sort);
  const search = useSessionStore((s) => s.search);
  const setFilter = useSessionStore((s) => s.setFilter);
  const setSort = useSessionStore((s) => s.setSort);
  const setSearch = useSessionStore((s) => s.setSearch);
  const approveHighConfidenceReview = useSessionStore((s) => s.approveHighConfidenceReview);
  const detailsInMemo = useSessionStore((s) => s.detailsInMemo);
  const fetchPreferences = useSessionStore((s) => s.fetchPreferences);
  const setDetailsInMemo = useSessionStore((s) => s.setDetailsInMemo);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchPreferences();
  }, [fetchPreferences]);

  return (
    <div className="border-b border-border">
      <div className="flex items-center gap-2 px-6 py-2">
        {/* Segmented tabs */}
        <div className="flex items-center rounded-lg bg-surface-raised p-0.5 gap-0.5">
          {TABS.map((tab) => {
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
                  className={`ml-1.5 text-xs tabular-nums ${
                    isActive ? 'text-text-secondary' : 'text-text-muted'
                  }`}
                >
                  {counts[tab.key]}
                </span>
              </button>
            );
          })}
        </div>

        {/* Approve high-confidence */}
        <Button
          variant="outline"
          size="sm"
          className="ml-2 h-8 text-xs gap-1.5 text-success border-success/40 hover:bg-success/10 hover:text-success"
          onClick={() => approveHighConfidenceReview()}
        >
          <CheckCheck className="h-3.5 w-3.5" />
          Approve high-confidence
        </Button>

        <label
          className="ml-2 inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer select-none"
          title="Put foreign currency/amount and instalment position into new row memos"
        >
          <Checkbox
            checked={detailsInMemo}
            onCheckedChange={(checked) => void setDetailsInMemo(checked === true)}
          />
          <span>Details in memo</span>
        </label>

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
            setSort({ field: value as SortState['field'], direction: sort.direction })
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
            setSort({ field: sort.field, direction: sort.direction === 'asc' ? 'desc' : 'asc' })
          }
          aria-label={sort.direction === 'asc' ? 'Sort ascending' : 'Sort descending'}
          title={sort.direction === 'asc' ? 'Ascending' : 'Descending'}
        >
          <ArrowUpDown className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}
