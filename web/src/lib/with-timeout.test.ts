import { afterEach, describe, it, expect, vi } from 'vitest';
import { withTimeout } from './with-timeout';

afterEach(() => {
  vi.useRealTimers();
});

describe('withTimeout', () => {
  it('returns what the request returns, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const result = await withTimeout(1_000, async (signal) => {
      seen = signal;
      return 'answered';
    });
    expect(result).toBe('answered');
    expect(seen?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects at the deadline and aborts the request, even one that ignores its signal', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const pending = withTimeout(1_000, (signal) => {
      seen = signal;
      return new Promise<never>(() => {});
    });
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'not an Error')
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(seen?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe('request timed out after 1000ms');
    expect(seen?.aborted).toBe(true);
  });

  it("passes on the request's own failure, and clears the timer", async () => {
    vi.useFakeTimers();
    await expect(withTimeout(1_000, () => Promise.reject(new Error('refused')))).rejects.toThrow(
      'refused'
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
