// @vitest-environment jsdom
import { Profiler, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { renderInTable } from '@/test-support/render-in-table';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import { candidateRow, pendingRow } from '@sync/test-support';
import { TransactionRow } from './transaction-row';
import { PendingUpdateRow } from './pending-update-row';

beforeEach(() => resetSessionStore());
afterEach(() => cleanup());

/** Two rows, each under its own Profiler, so we can count which one React re-rendered. */
function renderPair(a: ReactNode, b: ReactNode) {
  const renders = { a: 0, b: 0 };
  renderInTable(
    <>
      <Profiler id="a" onRender={() => void renders.a++}>
        {a}
      </Profiler>
      <Profiler id="b" onRender={() => void renders.b++}>
        {b}
      </Profiler>
    </>
  );
  return renders;
}

const PROPS = { focused: false, sessionId: 's1', provider: 'max' };

describe('row selection subscription', () => {
  // Every row used to subscribe to the whole `selectedRows` Set; `toggleRowSelection` builds a
  // new Set, so ONE checkbox re-rendered every row in the table. Each row now subscribes to
  // `selectedRows.has(key)` — a boolean that only changes for the row that was toggled.
  //
  // Assertion note: the untouched row's count must be UNCHANGED (that is the property under
  // test — verified to actually fail, at 3→5, when the row is reverted to subscribing to the
  // whole Set). The toggled row's own count is asserted with `toBeGreaterThan` rather than an
  // exact `+1`: Radix's controlled `Checkbox` fires its own internal effect-driven re-renders
  // per commit (measured: 3 Profiler commits per toggle here, not 1), which is framework noise
  // orthogonal to this store-subscription fix.
  it('toggling one new-transaction row re-renders only that row', () => {
    const renders = renderPair(
      <TransactionRow row={candidateRow({ rowId: 'r1' })} {...PROPS} />,
      <TransactionRow row={candidateRow({ rowId: 'r2' })} {...PROPS} />
    );
    const before = { ...renders };

    act(() => useSessionStore.getState().toggleRowSelection('r1'));

    expect(renders.b).toBe(before.b);
    expect(renders.a).toBeGreaterThan(before.a);
  });

  it('toggling one pending-update row re-renders only that row', () => {
    const renders = renderPair(
      <PendingUpdateRow row={pendingRow({ rowId: 'p1' })} {...PROPS} />,
      <PendingUpdateRow row={pendingRow({ rowId: 'p2' })} {...PROPS} />
    );
    const before = { ...renders };

    act(() => useSessionStore.getState().toggleRowSelection('p1'));

    expect(renders.b).toBe(before.b);
    expect(renders.a).toBeGreaterThan(before.a);
  });
});
