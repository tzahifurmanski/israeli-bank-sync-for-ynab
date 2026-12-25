// @vitest-environment jsdom
import { test, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react';
import { useSessionStore } from '@/stores/session-store';
import { CategoryPicker } from '@/components/pickers/category-picker';
import { ReviewFilters } from './review-filters';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the row picker's options are reachable apart from the category filter's", () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = () => {};

  const name = 'Everyday: Groceries';
  const categories = [
    {
      groupId: 'g1',
      groupName: 'Everyday',
      categories: [{ id: 'c1', name: 'Groceries', fullName: name }],
    },
  ];
  useSessionStore.setState({
    activeSession: { categories, newTransactions: [], pendingUpdates: [] } as never,
  });

  render(
    <>
      <ReviewFilters />
      <CategoryPicker
        sessionId="s"
        rowId="r"
        value={null}
        valueName={null}
        categories={categories}
        amount={-1}
        onUpdate={() => {}}
      />
    </>
  );
  fireEvent.click(screen.getByText('Select category...'));

  // The filter and the picker both offer the category; only the picker's is in its dialog.
  expect(screen.getAllByRole('option', { name })).toHaveLength(2);
  expect(within(screen.getByRole('dialog')).getAllByRole('option', { name })).toHaveLength(1);
});
