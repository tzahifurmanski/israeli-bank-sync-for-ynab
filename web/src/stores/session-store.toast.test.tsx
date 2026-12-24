// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { candidateRow, session } from '@sync/test-support';
import { useSessionStore } from './session-store';
import { resetSessionStore, stubFetch } from './test-support/session-store';

/**
 * The status messages through the real toast library: the other store tests replace it, so they
 * cannot see a message that the library drops.
 */

const store = () => useSessionStore.getState();
/** In short steps: `act` holds back every update until it ends, the library's own timers included. */
async function later(ms: number): Promise<void> {
  for (let waited = 0; waited < ms; waited += 25) {
    await act(() => new Promise<void>((resolve) => void setTimeout(resolve, 25)));
  }
}

beforeEach(() => {
  resetSessionStore();
  stubFetch();
  const row = candidateRow({ rowId: 'r1', categoryId: 'c1', categoryName: 'X' });
  useSessionStore.setState({
    activeSession: session({ id: 's1', newTransactions: [row], pendingUpdates: [] }),
  });
  render(<Toaster />);
});

afterEach(async () => {
  // The library keeps its messages outside React: let them leave before the next test.
  toast.dismiss();
  await later(300);
  cleanup();
  vi.restoreAllMocks();
});

it('shows the message and its Undo for an approval right after an Undo', async () => {
  await act(() => store().updateTransaction('s1', 'r1', { reviewStatus: 'skipped' }));
  await later(50);
  expect(screen.queryByText('Ignored 1')).not.toBeNull();
  await act(() => store().undoLastStatus());
  // The dismissed message is still leaving the screen.
  await later(50);
  await act(() => store().updateTransaction('s1', 'r1', { reviewStatus: 'approved' }));
  await later(500);
  expect(screen.queryByText('Approved 1')).not.toBeNull();
  expect(screen.queryAllByRole('button', { name: 'Undo' })).toHaveLength(1);
});

it('keeps one status message: a later one takes the place of the one before', async () => {
  await act(() => store().updateTransaction('s1', 'r1', { reviewStatus: 'skipped' }));
  await later(50);
  await act(() => store().updateTransaction('s1', 'r1', { reviewStatus: 'approved' }));
  await later(500);
  expect(screen.queryByText('Approved 1')).not.toBeNull();
  expect(screen.queryByText('Ignored 1')).toBeNull();
});
