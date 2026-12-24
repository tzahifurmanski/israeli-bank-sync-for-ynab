'use client';

import { useMemo } from 'react';
import { useSessionStore } from '@/stores/session-store';
import { Input } from '@/components/ui/input';

export function ReviewFilters({ merged = false }: { merged?: boolean }) {
  const single = useSessionStore((s) => s.activeSession);
  const sessions = useSessionStore((s) => s.activeSessions);
  const filter = useSessionStore((s) => s.filter);
  const setFilter = useSessionStore((s) => s.setFilter);
  const sort = useSessionStore((s) => s.sort);
  const setSort = useSessionStore((s) => s.setSort);
  const categories = useMemo(() => {
    const names = new Map<string, string>();
    for (const session of merged ? sessions : single ? [single] : []) {
      for (const group of session.categories) {
        for (const category of group.categories) names.set(category.id, category.fullName);
      }
      for (const row of [...session.newTransactions, ...session.pendingUpdates]) {
        if (row.categoryId && row.categoryName && !names.has(row.categoryId)) {
          names.set(row.categoryId, row.categoryName);
        }
      }
    }
    return [...names].sort(([, a], [, b]) => a.localeCompare(b));
  }, [merged, sessions, single]);

  return (
    <div className="flex flex-wrap items-center gap-3 px-6 pb-2 text-sm text-text-secondary">
      <label className="flex items-center gap-2">
        From
        <Input
          type="date"
          aria-label="From date"
          className="w-36 h-8 text-sm"
          value={filter.from ?? ''}
          onChange={(e) => setFilter({ from: e.target.value })}
        />
      </label>
      <label className="flex items-center gap-2">
        To
        <Input
          type="date"
          aria-label="To date"
          className="w-36 h-8 text-sm"
          value={filter.to ?? ''}
          onChange={(e) => setFilter({ to: e.target.value })}
        />
      </label>
      <select
        aria-label="Filter by category"
        className="h-8 max-w-64 rounded-md border border-border bg-background px-2"
        value={filter.categoryId === null ? 'none' : (filter.categoryId ?? '')}
        onChange={(e) =>
          setFilter({ categoryId: e.target.value === 'none' ? null : e.target.value || undefined })
        }
      >
        <option value="">All categories</option>
        <option value="none">No category</option>
        {categories.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          role="switch"
          checked={sort.groupByPayee ?? false}
          onChange={(e) => setSort({ ...sort, groupByPayee: e.target.checked })}
        />
        Group by payee
      </label>
      {(Boolean(filter.from) || Boolean(filter.to) || filter.categoryId !== undefined) && (
        <button
          className="text-primary hover:underline"
          onClick={() => setFilter({ from: '', to: '', categoryId: undefined })}
        >
          Clear dates and category
        </button>
      )}
    </div>
  );
}
