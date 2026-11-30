'use client';

import { useEffect, useEffectEvent } from 'react';

export interface SplitEditorRequest {
  /** The row the table asks to open an editor for (the keyboard's Enter), or none. */
  requestedKey: string | null | undefined;
  /** This row's key: its `gid` on `/review`, its `rowId` on `/session/[id]`. */
  rowKey: string;
  /** The row takes an editor now: not read-only, and a split or a split suggestion. */
  canOpen: boolean;
  /** Opens this row's split editor. */
  open: () => void;
  /** Tells the table the request was used, so it clears it. */
  onConsumed?: (() => void) | undefined;
}

/**
 * The keyboard `Enter` seam both review rows share: when the table's request names
 * this row, open its split editor and consume the request, once per request. A row that takes
 * no editor leaves the request alone, as Enter always was a no-op on a plain row.
 *
 * Only a new request (or the row's key) runs it. The row's state and callbacks change on every
 * render, and running on each of those would reopen an editor the person just closed while the
 * table still holds the request. `useEffectEvent` reads the row's latest state when the request
 * arrives without making it a reason to run, which is why no dependency list is cut by hand.
 */
export function useSplitEditorRequest({
  requestedKey,
  rowKey,
  canOpen,
  open,
  onConsumed,
}: SplitEditorRequest): void {
  const answer = useEffectEvent(() => {
    if (!canOpen) return;
    open();
    onConsumed?.();
  });

  useEffect(() => {
    if (requestedKey === rowKey) answer();
  }, [requestedKey, rowKey]);
}
