'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';

export type RowEditorKind = 'category' | 'payee' | 'transfer' | 'memo' | 'split';

export interface RowEditorRequest {
  key: string;
  kind: RowEditorKind;
}

export interface UseRowEditorRequestOptions {
  editorRequest: RowEditorRequest | null | undefined;
  rowKey: string;
  locked: boolean;
  canOpenCategory: boolean;
  canEditPayee: boolean;
  canOpenSplitOnEnter: boolean;
  canOpenSplit: boolean;
  onOpenSplit: () => void;
  onConsumed?: (() => void) | undefined;
}

/**
 * Shared keyboard editor dispatch for both review rows (`TransactionRow` and
 * `PendingUpdateRow`). Handles `Enter` (category picker, or split editor on an
 * existing split), `e` (payee), `t` (transfer), `m` (memo), and `s` (split editor),
 * and provides `rowRef` / `restoreFocus` so closing an editor returns focus to the row.
 */
export function useRowEditorRequest({
  editorRequest,
  rowKey,
  locked,
  canOpenCategory,
  canEditPayee,
  canOpenSplitOnEnter,
  canOpenSplit,
  onOpenSplit,
  onConsumed,
}: UseRowEditorRequestOptions) {
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [payeeOpen, setPayeeOpen] = useState(false);
  const [payeeMode, setPayeeMode] = useState<'all' | 'transfer'>('all');
  const memoRef = useRef<HTMLTextAreaElement>(null);
  const rowRef = useRef<HTMLTableRowElement>(null);

  const restoreFocus = useCallback(() => {
    rowRef.current?.focus();
  }, []);

  const handlePayeeOpenChange = useCallback((open: boolean) => {
    setPayeeOpen(open);
    if (!open) setPayeeMode('all');
  }, []);

  const dispatch = useEffectEvent((req: RowEditorRequest) => {
    onConsumed?.();
    if (locked) return;
    switch (req.kind) {
      case 'category':
        if (canOpenSplitOnEnter) onOpenSplit();
        else if (canOpenCategory) setCategoryOpen(true);
        break;
      case 'payee':
        if (canEditPayee) {
          setPayeeMode('all');
          setPayeeOpen(true);
        }
        break;
      case 'transfer':
        if (canEditPayee) {
          setPayeeMode('transfer');
          setPayeeOpen(true);
        }
        break;
      case 'memo':
        memoRef.current?.focus();
        break;
      case 'split':
        if (canOpenSplit) onOpenSplit();
        break;
    }
  });

  useEffect(() => {
    if (editorRequest?.key === rowKey) {
      dispatch(editorRequest);
    }
  }, [editorRequest, rowKey]);

  return {
    categoryOpen,
    setCategoryOpen,
    payeeOpen,
    payeeMode,
    handlePayeeOpenChange,
    memoRef,
    rowRef,
    restoreFocus,
  };
}
