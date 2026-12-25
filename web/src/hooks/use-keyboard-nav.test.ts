// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useKeyboardNav, type KeyboardNavActions } from './use-keyboard-nav';
import { stopRowKeys } from '@/lib/utils';

const ROW_IDS = ['r1', 'r2', 'r3'];

/** Dispatch a real, bubbling keydown so `window`'s listener (and any DOM ancestor's own
 *  listener, e.g. `stopRowKeys` on a row button) sees it exactly as a browser would. */
function pressKey(key: string, opts: KeyboardEventInit & { target?: Element } = {}) {
  const { target, ...init } = opts;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (target ?? document.body).dispatchEvent(event);
  return event;
}

afterEach(() => {
  // Testing Library's auto-cleanup is NOT wired up in this project (nothing in
  // vitest.setup.ts registers it), so every `renderHook` here — each installing a live
  // `window.addEventListener('keydown', ...)` — must be explicitly unmounted, or it stays
  // live into later tests in this file.
  cleanup();
  document.body.innerHTML = '';
});

describe('useKeyboardNav', () => {
  it('uses Ctrl/Cmd+Z for review undo while leaving text undo and redo alone', () => {
    const onUndo = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onUndo }));
    expect(pressKey('z', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(pressKey('z', { metaKey: true }).defaultPrevented).toBe(true);
    pressKey('z', { ctrlKey: true, shiftKey: true });
    pressKey('z', {
      metaKey: true,
      target: document.body.appendChild(document.createElement('input')),
    });
    expect(onUndo).toHaveBeenCalledTimes(2);
  });

  it('starts with nothing focused', () => {
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    expect(result.current.focusedIndex).toBe(-1);
    expect(result.current.focusedRowId).toBeNull();
  });

  it('j / ArrowDown move focus forward, clamped at the last row', () => {
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    act(() => {
      pressKey('j');
    });
    expect(result.current.focusedIndex).toBe(0);
    act(() => {
      pressKey('ArrowDown');
    });
    expect(result.current.focusedIndex).toBe(1);
    act(() => {
      pressKey('j');
    });
    expect(result.current.focusedIndex).toBe(2);
    act(() => {
      pressKey('j'); // already at the last row
    });
    expect(result.current.focusedIndex).toBe(2);
    expect(result.current.focusedRowId).toBe('r3');
  });

  it('k / ArrowUp move focus backward, clamped at the first row', () => {
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    act(() => {
      pressKey('j');
      pressKey('j');
    });
    expect(result.current.focusedIndex).toBe(1);
    act(() => {
      pressKey('k');
    });
    expect(result.current.focusedIndex).toBe(0);
    act(() => {
      pressKey('ArrowUp'); // already at the first row
    });
    expect(result.current.focusedIndex).toBe(0);
  });

  // Each key press is its own `act()` call: `case 'Enter'`/`' '`/`'x'`/`'e'` read
  // `focusedIndex` directly from the `handleKeyDown` closure (captured by the `useEffect` whose
  // deps include `focusedIndex`), not via a functional state updater — so the 'j' press must be
  // allowed to flush and re-render (installing a fresh closure) BEFORE the action key is fired,
  // or the action key would still see the stale pre-'j' closure and never call the action.

  it('Enter calls onOpenCategoryPicker for the focused row', () => {
    const onOpenCategoryPicker = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onOpenCategoryPicker }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('Enter');
    });
    expect(onOpenCategoryPicker).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('Space calls onToggleApprove for the focused row', () => {
    const onToggleApprove = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onToggleApprove }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey(' ');
    });
    expect(onToggleApprove).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it.each(['Enter', ' '])('leaves %j to the toolbar button after navigating rows', (key) => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    const onOpenCategoryPicker = vi.fn();
    const onToggleApprove = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onOpenCategoryPicker, onToggleApprove }));
    act(() => {
      pressKey('j');
    });
    button.focus();
    const event = pressKey(key, { target: button });

    expect(event.defaultPrevented).toBe(false);
    expect(onOpenCategoryPicker).not.toHaveBeenCalled();
    expect(onToggleApprove).not.toHaveBeenCalled();
  });

  it('moves focus from a toolbar button to the row before Space approves it', () => {
    const button = document.createElement('button');
    const row = document.createElement('div');
    row.dataset.rowId = 'r1';
    row.tabIndex = -1;
    document.body.append(button, row);
    const onToggleApprove = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onToggleApprove }));
    button.focus();
    act(() => {
      pressKey('j', { target: button });
    });
    pressKey(' ', { target: document.activeElement ?? document.body });
    expect(onToggleApprove).toHaveBeenCalledExactlyOnceWith('r1');
    expect(row).toHaveFocus();
  });

  it('x calls onToggleSkip for the focused row', () => {
    const onToggleSkip = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onToggleSkip }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('x');
    });
    expect(onToggleSkip).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('e calls onEditPayee for the focused row', () => {
    const onEditPayee = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onEditPayee }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('e');
    });
    expect(onEditPayee).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('m calls onEditMemo for the focused row', () => {
    const onEditMemo = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onEditMemo }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('m');
    });
    expect(onEditMemo).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('t calls onMakeTransfer for the focused row', () => {
    const onMakeTransfer = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onMakeTransfer }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('t');
    });
    expect(onMakeTransfer).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('s calls onOpenSplitEditor for the focused row', () => {
    const onOpenSplitEditor = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onOpenSplitEditor }));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('s');
    });
    expect(onOpenSplitEditor).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('? calls onOpenShortcutsHelp even when no row is focused', () => {
    const onOpenShortcutsHelp = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onOpenShortcutsHelp }));
    act(() => {
      pressKey('?', { shiftKey: true });
    });
    expect(onOpenShortcutsHelp).toHaveBeenCalledTimes(1);
  });

  it('ignores single-letter shortcuts when Ctrl, Meta, or Alt is held', () => {
    const actions: KeyboardNavActions = {
      onEditPayee: vi.fn(),
      onEditMemo: vi.fn(),
      onMakeTransfer: vi.fn(),
      onOpenSplitEditor: vi.fn(),
      onToggleSkip: vi.fn(),
    };
    renderHook(() => useKeyboardNav(ROW_IDS, actions));
    act(() => {
      pressKey('j');
    });
    act(() => {
      pressKey('e', { ctrlKey: true });
      pressKey('m', { metaKey: true });
      pressKey('t', { altKey: true });
      pressKey('s', { ctrlKey: true });
      pressKey('x', { metaKey: true });
    });
    expect(actions.onEditPayee).not.toHaveBeenCalled();
    expect(actions.onEditMemo).not.toHaveBeenCalled();
    expect(actions.onMakeTransfer).not.toHaveBeenCalled();
    expect(actions.onOpenSplitEditor).not.toHaveBeenCalled();
    expect(actions.onToggleSkip).not.toHaveBeenCalled();
  });

  it('Ctrl+f and Cmd+f call onFocusSearch; a plain "f" does not', () => {
    const onFocusSearch = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onFocusSearch }));
    act(() => {
      pressKey('f', { ctrlKey: true });
    });
    expect(onFocusSearch).toHaveBeenCalledTimes(1);
    act(() => {
      pressKey('f', { metaKey: true });
    });
    expect(onFocusSearch).toHaveBeenCalledTimes(2);
    act(() => {
      pressKey('f');
    });
    expect(onFocusSearch).toHaveBeenCalledTimes(2); // unchanged
  });

  it('Escape clears focus', () => {
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    act(() => {
      pressKey('j');
    });
    expect(result.current.focusedIndex).toBe(0);
    act(() => {
      pressKey('Escape');
    });
    expect(result.current.focusedIndex).toBe(-1);
    expect(result.current.focusedRowId).toBeNull();
  });

  it('Enter/Space/x/e/m/t/s are no-ops while nothing is focused', () => {
    const actions: KeyboardNavActions = {
      onOpenCategoryPicker: vi.fn(),
      onToggleApprove: vi.fn(),
      onToggleSkip: vi.fn(),
      onEditPayee: vi.fn(),
      onEditMemo: vi.fn(),
      onMakeTransfer: vi.fn(),
      onOpenSplitEditor: vi.fn(),
    };
    renderHook(() => useKeyboardNav(ROW_IDS, actions));
    act(() => {
      pressKey('Enter');
      pressKey(' ');
      pressKey('x');
      pressKey('e');
      pressKey('m');
      pressKey('t');
      pressKey('s');
    });
    expect(actions.onOpenCategoryPicker).not.toHaveBeenCalled();
    expect(actions.onToggleApprove).not.toHaveBeenCalled();
    expect(actions.onToggleSkip).not.toHaveBeenCalled();
    expect(actions.onEditPayee).not.toHaveBeenCalled();
    expect(actions.onEditMemo).not.toHaveBeenCalled();
    expect(actions.onMakeTransfer).not.toHaveBeenCalled();
    expect(actions.onOpenSplitEditor).not.toHaveBeenCalled();
  });

  it('ignores every shortcut while a [role="dialog"] is open', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    const onToggleApprove = vi.fn();
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, { onToggleApprove }));

    act(() => {
      pressKey('j');
    });
    expect(result.current.focusedIndex).toBe(-1);
    act(() => {
      pressKey(' ');
    });
    expect(onToggleApprove).not.toHaveBeenCalled();
  });

  // ── the guard: a key whose event target is an actual form control is ignored ──
  // Negative-tested (see the report): the guard in use-keyboard-nav.ts was temporarily
  // commented out, this test went red, and the guard was restored.
  describe('typing inside a form control is ignored', () => {
    it.each(['input', 'textarea', 'select'] as const)(
      'j targeting a <%s> does not move focus',
      (tag) => {
        const el = document.createElement(tag);
        document.body.appendChild(el);
        const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
        act(() => {
          pressKey('j', { target: el });
        });
        expect(result.current.focusedIndex).toBe(-1);
      }
    );

    it('Escape targeting an input blurs it instead of clearing row focus', () => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      input.focus();
      expect(document.activeElement).toBe(input);
      renderHook(() => useKeyboardNav(ROW_IDS, {}));
      act(() => {
        pressKey('Escape', { target: input });
      });
      expect(document.activeElement).not.toBe(input);
    });

    it('a key NOT targeting a form control is still handled (control proof)', () => {
      const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
      act(() => {
        pressKey('j', { target: document.body });
      });
      expect(result.current.focusedIndex).toBe(0);
    });
  });

  describe('setFocusedRowId', () => {
    it('focuses the row matching a known id', () => {
      const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
      act(() => {
        result.current.setFocusedRowId('r2');
      });
      expect(result.current.focusedIndex).toBe(1);
      expect(result.current.focusedRowId).toBe('r2');
    });

    it('an unknown row id leaves focus where it was', () => {
      const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
      act(() => {
        result.current.setFocusedRowId('r2');
      });
      act(() => {
        result.current.setFocusedRowId('nope');
      });
      expect(result.current.focusedIndex).toBe(1);
    });

    it('null clears focus', () => {
      const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
      act(() => {
        result.current.setFocusedRowId('r1');
      });
      act(() => {
        result.current.setFocusedRowId(null);
      });
      expect(result.current.focusedIndex).toBe(-1);
    });
  });

  describe('when the list changes under the highlight', () => {
    const start = (at: string) => {
      const onToggleApprove = vi.fn();
      const actions = { onToggleApprove };
      const view = renderHook(({ ids }) => useKeyboardNav(ids, actions), {
        initialProps: { ids: ROW_IDS },
      });
      act(() => {
        view.result.current.setFocusedRowId(at);
      });
      return { ...view, onToggleApprove };
    };

    it('stays on the row that an edit moved, so Space approves that row', () => {
      const { result, rerender, onToggleApprove } = start('r1');
      rerender({ ids: ['r2', 'r3', 'r1'] });
      expect(result.current.focusedRowId).toBe('r1');
      expect(result.current.focusedIndex).toBe(2);
      pressKey(' ');
      expect(onToggleApprove).toHaveBeenCalledExactlyOnceWith('r1');
    });

    it('goes to the row that took the place of one that left, and stays with it', () => {
      const { result, rerender } = start('r2');
      rerender({ ids: ['r1', 'r3'] });
      expect(result.current.focusedRowId).toBe('r3');
      rerender({ ids: ['r3', 'r1'] });
      expect(result.current.focusedRowId).toBe('r3');
    });

    it('is on no row while the list is empty, and on the same row once it is back', () => {
      const { result, rerender } = start('r2');
      rerender({ ids: [] });
      expect(result.current.focusedRowId).toBeNull();
      expect(result.current.focusedIndex).toBe(-1);
      rerender({ ids: ['r3', 'r2', 'r1'] });
      expect(result.current.focusedRowId).toBe('r2');
    });
  });

  it('follows the focus to a row, but not to a control inside one', () => {
    for (const id of ['r2', 'r3']) {
      const row = document.body.appendChild(document.createElement('div'));
      row.dataset.rowId = id;
      row.tabIndex = -1;
      row.appendChild(document.createElement('button'));
    }
    const at = (selector: string) => document.querySelector<HTMLElement>(selector);
    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    act(() => at('[data-row-id="r3"]')?.focus());
    expect(result.current.focusedRowId).toBe('r3');
    act(() => at('[data-row-id="r2"] button')?.focus());
    expect(result.current.focusedRowId).toBe('r3');
  });

  it('scrolls the newly-focused row into view', () => {
    const row = document.createElement('div');
    row.setAttribute('data-row-id', 'r2');
    document.body.appendChild(row);
    const spy = vi.spyOn(row, 'scrollIntoView');

    const { result } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    act(() => {
      result.current.setFocusedRowId('r2');
    });

    expect(spy).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', behavior: 'smooth' });
  });

  it('removes its window keydown listener on unmount', () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { unmount } = renderHook(() => useKeyboardNav(ROW_IDS, {}));
    unmount();
    expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function));
  });
});

// ── stopRowKeys (web/src/lib/utils.ts) ────────────────────────────────────────
// The per-row-button guard: a row action button wires this as its own `onKeyDown` so that
// Space/Enter activating the BUTTON never also bubbles up to `useKeyboardNav`'s window
// listener and re-triggers the j/k-focused row's action a second time. The PURE unit cases
// for `stopRowKeys` itself live in web/src/lib/utils.test.ts, next to the function; this file
// keeps only the end-to-end DOM proof below, since it needs both modules together.
describe('stopRowKeys (end-to-end with useKeyboardNav)', () => {
  it('a button wired with stopRowKeys keeps its own Enter from reaching the window-level useKeyboardNav listener', () => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.addEventListener('keydown', (e) => stopRowKeys(e as unknown as ReactKeyboardEvent));

    const onOpenCategoryPicker = vi.fn();
    renderHook(() => useKeyboardNav(ROW_IDS, { onOpenCategoryPicker }));
    act(() => {
      pressKey('j'); // focus r1 first
    });
    act(() => {
      pressKey('Enter', { target: button });
    });

    expect(onOpenCategoryPicker).not.toHaveBeenCalled();
  });
});
