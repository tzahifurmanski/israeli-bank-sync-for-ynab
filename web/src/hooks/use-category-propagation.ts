'use client';

import { useCallback } from 'react';
import { toast } from 'sonner';
import { useSessionStore } from '@/stores/session-store';

/**
 * How the caller's table addresses a row in the DOM (`data-row-id`): the single-session
 * screen uses the bare `rowId`, the multi-account review uses the composite `gid`.
 */
type RowKeyFn = (sessionId: string, rowId: string) => string;

/**
 * Approving a row with a category spreads that category onto the other still-uncategorized
 * rows for the same expense (see `@sync/category-propagation`). This hook is the UI half:
 * it runs the store action, then pulses the rows it filled and offers a toast with Undo.
 *
 * Silent when nothing was filled. Returns a stable callback to drop into `handleToggleApprove`.
 */
export function useCategoryPropagation(keyOf: RowKeyFn) {
  const propagateCategoryToSiblings = useSessionStore((s) => s.propagateCategoryToSiblings);

  return useCallback(
    async (sessionId: string, rowId: string) => {
      const outcome = await propagateCategoryToSiblings(sessionId, rowId);
      if (!outcome) return;

      for (const target of outcome.targets) {
        const el = document.querySelector(
          `[data-row-id="${keyOf(target.sessionId, target.rowId)}"]`
        );
        if (!el) continue;
        el.classList.remove('animate-highlight');
        void (el as HTMLElement).offsetWidth; // force reflow so the animation restarts
        el.classList.add('animate-highlight');
      }

      const count = outcome.targets.length;
      const description = `Applied ${outcome.categoryName} to ${count} more transaction${
        count > 1 ? 's' : ''
      }`;

      toast.success(description, {
        action: { label: 'Undo', onClick: outcome.undo },
      });
    },
    [propagateCategoryToSiblings, keyOf]
  );
}
