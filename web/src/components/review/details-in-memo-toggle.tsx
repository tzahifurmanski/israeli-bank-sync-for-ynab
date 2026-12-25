'use client';

import { useEffect } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { useSessionStore } from '@/stores/session-store';

/**
 * Shared "Details in memo" preference loader and toggle for both `/review` (`ReviewToolbar`)
 * and `/session/[id]` (`FilterBar`).
 */
export function DetailsInMemoToggle() {
  const detailsInMemo = useSessionStore((s) => s.detailsInMemo);
  const fetchPreferences = useSessionStore((s) => s.fetchPreferences);
  const setDetailsInMemo = useSessionStore((s) => s.setDetailsInMemo);

  useEffect(() => {
    void fetchPreferences();
  }, [fetchPreferences]);

  return (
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
  );
}
