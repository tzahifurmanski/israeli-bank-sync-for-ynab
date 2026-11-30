// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useRefreshOnFocus } from './use-refresh-on-focus';

describe('useRefreshOnFocus', () => {
  it('calls refresh on every window focus while mounted, and stops after unmount', () => {
    const refresh = vi.fn();
    const { unmount } = renderHook(() => useRefreshOnFocus(refresh));

    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    expect(refresh).toHaveBeenCalledTimes(2);

    unmount();
    window.dispatchEvent(new Event('focus'));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not call refresh on mount or on other events', () => {
    const refresh = vi.fn();
    renderHook(() => useRefreshOnFocus(refresh));

    window.dispatchEvent(new Event('blur'));
    expect(refresh).not.toHaveBeenCalled();
  });
});
