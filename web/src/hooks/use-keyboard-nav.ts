'use client';

import { useCallback, useEffect, useState } from 'react';

export interface KeyboardNavActions {
  onUndo?: (() => void | Promise<void>) | undefined;
  onOpenCategoryPicker?: (rowId: string) => void;
  onToggleApprove?: (rowId: string) => void;
  onToggleSkip?: (rowId: string) => void;
  onEditPayee?: (rowId: string) => void;
  onEditMemo?: (rowId: string) => void;
  onMakeTransfer?: (rowId: string) => void;
  onOpenSplitEditor?: (rowId: string) => void;
  onOpenShortcutsHelp?: () => void;
  onFocusSearch?: () => void;
}

const NO_ROW = { id: null, index: -1 };

export function useKeyboardNav(rowIds: string[], actions: KeyboardNavActions) {
  // The row, not only its place: an edit can move it in a sorted list, and the next key must act
  // on the same row. The place is for a row that leaves the list: the one after it takes over.
  const [highlight, setHighlight] = useState<{ id: string | null; index: number }>(NO_ROW);
  const known = highlight.id === null ? -1 : rowIds.indexOf(highlight.id);
  const place = known >= 0 ? known : highlight.index;
  const focusedRowId = rowIds[place] ?? null;
  const focusedIndex = focusedRowId === null ? -1 : place;
  // Not while no row has the place: a list that is empty for a moment gets its highlight back.
  if (focusedRowId !== null && (focusedRowId !== highlight.id || place !== highlight.index)) {
    setHighlight({ id: focusedRowId, index: place });
  }

  const setFocusedRowId = useCallback(
    (rowId: string | null) => {
      if (rowId === null) {
        setHighlight(NO_ROW);
      } else {
        const index = rowIds.indexOf(rowId);
        if (index >= 0) setHighlight({ id: rowId, index });
      }
    },
    [rowIds]
  );

  useEffect(() => {
    // Several navigation keys can arrive before React installs the next listener.
    let index = focusedIndex;

    function navigateTo(next: number) {
      const id = rowIds[next];
      if (id === undefined) return;
      index = next;
      setHighlight({ id, index: next });
      document.querySelector<HTMLElement>(`[data-row-id="${id}"]`)?.focus({ preventScroll: true });
    }

    function handleKeyDown(e: KeyboardEvent) {
      // Don't intercept if user is typing in an input/textarea/contentEditable
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        // Allow Escape to blur out of inputs
        if (e.key === 'Escape') {
          target?.blur();
          e.preventDefault();
        }
        return;
      }

      // Don't intercept if a dialog is open (command palette, shortcuts help, etc.) — let it handle all keys.
      if (document.querySelector('[role="dialog"]')) return;

      if (e.key === 'f' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        actions.onFocusSearch?.();
        return;
      }

      if (
        e.key === 'z' &&
        actions.onUndo &&
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        !e.defaultPrevented &&
        !e.repeat
      ) {
        e.preventDefault();
        void actions.onUndo();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Tabbing away from a row leaves its index selected. Let the focused control activate.
      if (
        (e.key === 'Enter' || e.key === ' ') &&
        target instanceof Element &&
        target.closest('button, a[href]')
      ) {
        return;
      }

      // The focused row's id, or undefined when nothing in the list is focused.
      const focused = rowIds[index];

      switch (e.key) {
        case 'z':
          if (
            actions.onUndo &&
            (e.ctrlKey || e.metaKey) &&
            !e.shiftKey &&
            !e.altKey &&
            !e.defaultPrevented &&
            !e.repeat &&
            !(e.target instanceof HTMLElement && e.target.isContentEditable)
          ) {
            e.preventDefault();
            void actions.onUndo();
          }
          break;

        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          navigateTo(Math.min(index + 1, rowIds.length - 1));
          break;

        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          if (index >= 0) navigateTo(Math.max(index - 1, 0));
          break;

        case 'Enter':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onOpenCategoryPicker?.(focused);
          }
          break;

        case ' ':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onToggleApprove?.(focused);
          }
          break;

        case 'x':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onToggleSkip?.(focused);
          }
          break;

        case 'e':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onEditPayee?.(focused);
          }
          break;

        case 'm':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onEditMemo?.(focused);
          }
          break;

        case 't':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onMakeTransfer?.(focused);
          }
          break;

        case 's':
          if (focused !== undefined) {
            e.preventDefault();
            actions.onOpenSplitEditor?.(focused);
          }
          break;

        case '?':
          e.preventDefault();
          actions.onOpenShortcutsHelp?.();
          break;

        case 'Escape':
          setHighlight(NO_ROW);
          break;
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [focusedIndex, rowIds, actions]);

  // An editor gives the focus back to its row, also when the mouse opened it on another row than
  // the highlighted one. The keys act on the row that has the focus.
  useEffect(() => {
    function handleFocusIn(e: FocusEvent) {
      const rowId = e.target instanceof HTMLElement ? e.target.dataset.rowId : undefined;
      if (rowId !== undefined) setFocusedRowId(rowId);
    }
    document.addEventListener('focusin', handleFocusIn);
    return () => document.removeEventListener('focusin', handleFocusIn);
  }, [setFocusedRowId]);

  // A list refresh can change the highlighted row while a field has focus.
  useEffect(() => {
    if (focusedRowId !== null) {
      document.querySelector(`[data-row-id="${focusedRowId}"]`)?.scrollIntoView({
        block: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [focusedRowId]);

  return {
    focusedIndex,
    focusedRowId,
    setFocusedRowId,
  };
}
