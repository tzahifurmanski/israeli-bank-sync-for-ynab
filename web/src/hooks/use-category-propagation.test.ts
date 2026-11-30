// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { toast } from 'sonner';
import { useCategoryPropagation } from './use-category-propagation';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore, stubFetch } from '@/stores/test-support/session-store';
import { candidateRow, session } from '@sync/test-support';
import type { SyncSessionCandidate } from '@sync/types';

// This hook is the UI half of `propagateCategoryToSiblings` (the store action itself is fully
// pinned by `src/stores/session-store.propagation.test.ts`): it drives the REAL store, then
// pulses the DOM rows the store filled and offers an Undo toast. `sonner` is the only mock —
// everything else (the store, the pure propagation helpers it calls) is real.
vi.mock('sonner', () => ({
  toast: { success: vi.fn() },
}));

// ── Fixtures ──────────────────────────────────────────────────────────────────

function approvedSourceRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    rowId: 'new-3',
    payeeName: 'Bee Drugstore',
    provider: { date: '2026-02-01', amount: -100, description: 'Bee Drugstore', type: 'normal' },
    categoryId: 'cat-groceries',
    categoryName: '🍎 Groceries',
    reviewStatus: 'approved',
    ...over,
  });
}

function siblingRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    rowId: 'new-1',
    payeeName: 'Bee Drugstore',
    provider: { date: '2026-02-02', amount: -40, description: 'Bee Drugstore', type: 'normal' },
    ...over,
  });
}

beforeEach(() => {
  resetSessionStore();
  vi.mocked(toast.success).mockClear();
});
afterEach(() => {
  // Testing Library's auto-cleanup is NOT wired up in this project (nothing in
  // vitest.setup.ts registers it), so every `renderHook` here must be explicitly unmounted —
  // otherwise its effects (and any DOM listeners a future hook adds) would stay live into the
  // next test. `innerHTML` reset still clears the ad hoc nodes tests append themselves.
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

/** This test's row components address a row by its bare `rowId` (single-session scheme). */
const keyOf = (_sessionId: string, rowId: string) => rowId;

/** Read the most recent `toast.success(description, options)` call, typed. */
function readToastCall(): [string, { action: { label: string; onClick: () => void } }] {
  const calls = vi.mocked(toast.success).mock.calls;
  return calls[calls.length - 1] as unknown as [
    string,
    { action: { label: string; onClick: () => void } },
  ];
}

describe('useCategoryPropagation', () => {
  it('pulses the filled row and shows a singular Undo toast', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: session({ newTransactions: [siblingRow(), approvedSourceRow()] }),
    });
    const rowEl = document.createElement('div');
    rowEl.setAttribute('data-row-id', 'new-1');
    document.body.appendChild(rowEl);

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });

    expect(rowEl.classList.contains('animate-highlight')).toBe(true);
    expect(toast.success).toHaveBeenCalledTimes(1);
    const [description, options] = readToastCall();
    expect(description).toBe('Applied 🍎 Groceries to 1 more transaction');
    expect(options.action.label).toBe('Undo');
    expect(typeof options.action.onClick).toBe('function');
    const filled = useSessionStore
      .getState()
      .activeSession!.newTransactions.find((r) => r.rowId === 'new-1')!;
    expect(filled.categoryId).toBe('cat-groceries');
  });

  it('pluralizes the toast description for more than one filled row', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          siblingRow({ rowId: 'new-1' }),
          siblingRow({ rowId: 'new-2' }),
          approvedSourceRow(),
        ],
      }),
    });

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });

    expect(toast.success).toHaveBeenCalledTimes(1);
    const [description] = readToastCall();
    expect(description).toBe('Applied 🍎 Groceries to 2 more transactions');
  });

  it('re-pulses even a row with no matching DOM node — the toast still fires', async () => {
    stubFetch();
    // No `data-row-id` element created for 'new-1' — nothing to pulse.
    useSessionStore.setState({
      activeSession: session({ newTransactions: [siblingRow(), approvedSourceRow()] }),
    });

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });

    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("the toast's Undo action calls the store's undo, restoring the filled row's prior category", async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: session({ newTransactions: [siblingRow(), approvedSourceRow()] }),
    });

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });
    expect(
      useSessionStore.getState().activeSession!.newTransactions.find((r) => r.rowId === 'new-1')!
        .categoryId
    ).toBe('cat-groceries');

    const [, options] = readToastCall();
    // `undo()` fires its own fire-and-forget `void updateTransaction(...)` per row, but that
    // call's optimistic `set()` runs synchronously before its first `await` — no flush needed
    // to observe it here.
    act(() => {
      options.action.onClick();
    });

    expect(
      useSessionStore.getState().activeSession!.newTransactions.find((r) => r.rowId === 'new-1')!
        .categoryId
    ).toBeNull();
  });

  it('does nothing — no pulse, no toast — when the approved row has no category', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          siblingRow(),
          approvedSourceRow({ categoryId: null, categoryName: null }),
        ],
      }),
    });
    const rowEl = document.createElement('div');
    rowEl.setAttribute('data-row-id', 'new-1');
    document.body.appendChild(rowEl);

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });

    expect(toast.success).not.toHaveBeenCalled();
    expect(rowEl.classList.contains('animate-highlight')).toBe(false);
  });

  it('does nothing when there is no sibling to fill', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: session({ newTransactions: [approvedSourceRow()] }),
    });

    const { result } = renderHook(() => useCategoryPropagation(keyOf));
    await act(async () => {
      await result.current('s1', 'new-3');
    });

    expect(toast.success).not.toHaveBeenCalled();
  });
});
