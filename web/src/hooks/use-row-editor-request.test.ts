// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useRowEditorRequest, type UseRowEditorRequestOptions } from './use-row-editor-request';

afterEach(() => cleanup());

function setup(initial: UseRowEditorRequestOptions) {
  return renderHook((props: UseRowEditorRequestOptions) => useRowEditorRequest(props), {
    initialProps: initial,
  });
}

const base = (over: Partial<UseRowEditorRequestOptions> = {}): UseRowEditorRequestOptions => ({
  editorRequest: null,
  rowKey: 'r1',
  locked: false,
  canOpenCategory: true,
  canEditPayee: true,
  canOpenSplitOnEnter: true,
  canOpenSplit: true,
  onOpenSplit: vi.fn(),
  onConsumed: vi.fn(),
  ...over,
});

const request = { key: 'r1', kind: 'category' } as const;

describe('useRowEditorRequest', () => {
  it('opens the editor and consumes the request when the table asks for this row', () => {
    const props = base({ editorRequest: request });
    setup(props);

    expect(props.onOpenSplit).toHaveBeenCalledTimes(1);
    expect(props.onConsumed).toHaveBeenCalledTimes(1);
  });

  it('ignores a request for another row', () => {
    const props = base({ editorRequest: { ...request, key: 'r2' } });
    setup(props);

    expect(props.onOpenSplit).not.toHaveBeenCalled();
    expect(props.onConsumed).not.toHaveBeenCalled();
  });

  it('consumes a request for a locked row without opening it', () => {
    const props = base({ editorRequest: request, locked: true });
    setup(props);

    expect(props.onOpenSplit).not.toHaveBeenCalled();
    expect(props.onConsumed).toHaveBeenCalledTimes(1);
  });

  it('acts once per request: a re-render with the same request does not open it again', () => {
    // The person closed the editor while the table still holds the request (a parent that has
    // not cleared it yet). New callbacks and a changed row on the next render must not reopen it.
    const first = base({ editorRequest: request });
    const { rerender } = setup(first);
    const second = base({ editorRequest: request });
    rerender(second);
    rerender({ ...second, locked: true });
    rerender(second);

    expect(first.onOpenSplit).toHaveBeenCalledTimes(1);
    expect(second.onOpenSplit).not.toHaveBeenCalled();
  });

  it('reads the latest row when the request arrives: a row that became openable opens', () => {
    const { rerender } = setup(base({ locked: true }));
    const later = base({ editorRequest: request, locked: false });
    rerender(later);

    expect(later.onOpenSplit).toHaveBeenCalledTimes(1);
    expect(later.onConsumed).toHaveBeenCalledTimes(1);
  });

  it('a new request for the same row, after the last was cleared, opens it again', () => {
    const props = base({ editorRequest: request });
    const { rerender } = setup(props);
    rerender({ ...props, editorRequest: null });
    rerender({ ...props, editorRequest: request });

    expect(props.onOpenSplit).toHaveBeenCalledTimes(2);
  });
});
