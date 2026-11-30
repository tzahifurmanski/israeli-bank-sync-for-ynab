import { describe, it, expect, vi } from 'vitest';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { stopRowKeys } from './utils';

// Pure unit cases for `stopRowKeys`, colocated with the function it tests (review-batch B3
// cleanup — these lived in `web/src/hooks/use-keyboard-nav.test.ts`, whose own end-to-end DOM
// case for the SAME function stays there since it needs `useKeyboardNav` too).
describe('stopRowKeys', () => {
  it('stops propagation for Space and Enter', () => {
    const stopSpace = vi.fn();
    stopRowKeys({ key: ' ', stopPropagation: stopSpace } as unknown as ReactKeyboardEvent);
    expect(stopSpace).toHaveBeenCalledTimes(1);

    const stopEnter = vi.fn();
    stopRowKeys({ key: 'Enter', stopPropagation: stopEnter } as unknown as ReactKeyboardEvent);
    expect(stopEnter).toHaveBeenCalledTimes(1);
  });

  it('leaves every other key alone', () => {
    const stop = vi.fn();
    stopRowKeys({ key: 'a', stopPropagation: stop } as unknown as ReactKeyboardEvent);
    expect(stop).not.toHaveBeenCalled();
  });
});
