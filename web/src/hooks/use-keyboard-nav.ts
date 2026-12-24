'use client';

import { useCallback, useEffect, useState } from 'react';

export interface KeyboardNavActions {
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

export function useKeyboardNav(rowIds: string[], actions: KeyboardNavActions) {
  const [focusedIndex, setFocusedIndex] = useState(-1);

  // Out of range (-1 = nothing focused, or a list that shrank) reads as no row.
  const focusedRowId = rowIds[focusedIndex] ?? null;

  const setFocusedRowId = useCallback(
    (rowId: string | null) => {
      if (rowId === null) {
        setFocusedIndex(-1);
      } else {
        const idx = rowIds.indexOf(rowId);
        if (idx >= 0) setFocusedIndex(idx);
      }
    },
    [rowIds]
  );

  useEffect(() => {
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
      const focused = rowIds[focusedIndex];

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          setFocusedIndex((prev) => (prev < rowIds.length - 1 ? prev + 1 : prev));
          break;

        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          setFocusedIndex((prev) => (prev > 0 ? prev - 1 : prev));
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
          setFocusedIndex(-1);
          break;
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [focusedIndex, rowIds, actions]);

  // Scroll focused row into view and keep DOM focus on the row when navigating
  useEffect(() => {
    const focused = rowIds[focusedIndex];
    if (focused !== undefined) {
      const el = document.querySelector(`[data-row-id="${focused}"]`);
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      if (el instanceof HTMLElement && el.tabIndex >= -1) {
        const active = document.activeElement;
        if (!active || active === document.body || active.hasAttribute('data-row-id')) {
          el.focus({ preventScroll: true });
        }
      }
    }
  }, [focusedIndex, rowIds]);

  return {
    focusedIndex,
    focusedRowId,
    setFocusedIndex,
    setFocusedRowId,
  };
}
