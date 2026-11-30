// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useNow } from './use-now';

const T0 = Date.parse('2026-11-15T20:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Move the fake clock (and its timers) on, inside React's act. */
function tick(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('useNow', () => {
  it('re-reads the wall clock every interval while it has one', () => {
    const { result } = renderHook(() => useNow(1000));
    expect(result.current).toBe(T0);
    tick(1000);
    expect(result.current).toBe(T0 + 1000);
    tick(2000);
    expect(result.current).toBe(T0 + 3000);
  });

  it('holds still and leaves no timer behind while it has no interval', () => {
    const { result } = renderHook(() => useNow(null));
    tick(5000);
    expect(result.current).toBe(T0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops ticking when the interval is taken away, and catches up at once when it returns', () => {
    const { result, rerender } = renderHook<number, { ms: number | null }>(({ ms }) => useNow(ms), {
      initialProps: { ms: 1000 },
    });
    rerender({ ms: null });
    expect(vi.getTimerCount()).toBe(0);
    tick(10_000);
    expect(result.current).toBe(T0);

    rerender({ ms: 1000 });
    expect(result.current).toBe(T0 + 10_000); // not a stale clock until the first tick
  });

  it('clears its timer on unmount', () => {
    const { unmount } = renderHook(() => useNow(1000));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
