// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useSplitEditorRequest, type SplitEditorRequest } from './use-split-editor-request';

afterEach(() => cleanup());

function setup(initial: SplitEditorRequest) {
  return renderHook((props: SplitEditorRequest) => useSplitEditorRequest(props), {
    initialProps: initial,
  });
}

const base = (over: Partial<SplitEditorRequest> = {}): SplitEditorRequest => ({
  requestedKey: null,
  rowKey: 'r1',
  canOpen: true,
  open: vi.fn(),
  onConsumed: vi.fn(),
  ...over,
});

describe('useSplitEditorRequest (the keyboard Enter seam of both review rows)', () => {
  it('opens the editor and consumes the request when the table asks for this row', () => {
    const props = base({ requestedKey: 'r1' });
    setup(props);

    expect(props.open).toHaveBeenCalledTimes(1);
    expect(props.onConsumed).toHaveBeenCalledTimes(1);
  });

  it('ignores a request for another row', () => {
    const props = base({ requestedKey: 'r2' });
    setup(props);

    expect(props.open).not.toHaveBeenCalled();
    expect(props.onConsumed).not.toHaveBeenCalled();
  });

  it('leaves the request in place for a row that cannot open an editor', () => {
    const props = base({ requestedKey: 'r1', canOpen: false });
    setup(props);

    expect(props.open).not.toHaveBeenCalled();
    expect(props.onConsumed).not.toHaveBeenCalled();
  });

  it('acts once per request: a re-render with the same request does not open it again', () => {
    // The person closed the editor while the table still holds the request (a parent that has
    // not cleared it yet). New callbacks and a changed row on the next render must not reopen it.
    const first = base({ requestedKey: 'r1' });
    const { rerender } = setup(first);
    const second = base({ requestedKey: 'r1' });
    rerender(second);
    rerender({ ...second, canOpen: true, open: vi.fn() });

    expect(first.open).toHaveBeenCalledTimes(1);
    expect(second.open).not.toHaveBeenCalled();
  });

  it('reads the latest row when the request arrives: a row that became openable opens', () => {
    const { rerender } = setup(base({ canOpen: false }));
    const later = base({ requestedKey: 'r1', canOpen: true });
    rerender(later);

    expect(later.open).toHaveBeenCalledTimes(1);
    expect(later.onConsumed).toHaveBeenCalledTimes(1);
  });

  it('a new request for the same row, after the last was cleared, opens it again', () => {
    const props = base({ requestedKey: 'r1' });
    const { rerender } = setup(props);
    rerender({ ...props, requestedKey: null });
    rerender({ ...props, requestedKey: 'r1' });

    expect(props.open).toHaveBeenCalledTimes(2);
  });
});
