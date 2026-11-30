// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoInput } from './memo-input';

afterEach(() => cleanup());

const input = () => screen.getByPlaceholderText('Add memo...');

describe('MemoInput', () => {
  it('resyncs to a new store value while unfocused', () => {
    const { rerender } = render(<MemoInput memo="a" onCommit={vi.fn()} />);
    rerender(<MemoInput memo="b" onCommit={vi.fn()} />);
    expect(input()).toHaveValue('b');
  });

  it('resyncs while focused when the draft is untouched (focus alone is not an edit)', () => {
    // Before: the resync guard was "not focused", so a store change landing while the field was
    // focused but unedited was skipped — and the stale draft would have been committed back
    // over the newer store value on blur.
    const onCommit = vi.fn();
    const { rerender } = render(<MemoInput memo="a" onCommit={onCommit} />);
    input().focus();
    rerender(<MemoInput memo="b" onCommit={onCommit} />);
    expect(input()).toHaveValue('b');
    fireEvent.blur(input());
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('keeps an in-progress draft when the store changes while the input has focus', () => {
    const { rerender } = render(<MemoInput memo="a" onCommit={vi.fn()} />);
    input().focus();
    fireEvent.change(input(), { target: { value: 'draft' } });
    rerender(<MemoInput memo="c" onCommit={vi.fn()} />);
    expect(input()).toHaveValue('draft');
  });

  it('commits the trimmed draft on blur, null for empty, only when it differs from the current store value', () => {
    const onCommit = vi.fn();
    const { rerender } = render(<MemoInput memo={null} onCommit={onCommit} />);
    fireEvent.change(input(), { target: { value: '  lunch ' } });
    fireEvent.blur(input());
    expect(onCommit).toHaveBeenCalledWith('lunch');

    // The store now has 'lunch' — re-render with that prop before clearing, so the second
    // blur's diff (null vs 'lunch') is real rather than comparing null to itself.
    onCommit.mockClear();
    rerender(<MemoInput memo="lunch" onCommit={onCommit} />);
    fireEvent.change(input(), { target: { value: '   ' } });
    fireEvent.blur(input());
    expect(onCommit).toHaveBeenCalledWith(null);
  });

  it('does not commit when the draft equals the store value', () => {
    const onCommit = vi.fn();
    render(<MemoInput memo="same" onCommit={onCommit} />);
    fireEvent.blur(input());
    expect(onCommit).not.toHaveBeenCalled();
  });

  describe('long and multi-line memos', () => {
    it('is a textarea, so a long memo wraps instead of scrolling out of a one-line input', () => {
      render(<MemoInput memo="a long memo" onCommit={vi.fn()} />);
      expect(input().tagName).toBe('TEXTAREA');
    });

    it('Enter commits the draft (blurs the field)', () => {
      const onCommit = vi.fn();
      render(<MemoInput memo={null} onCommit={onCommit} />);
      input().focus();
      fireEvent.change(input(), { target: { value: 'lunch' } });
      expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(false); // no newline inserted
      expect(onCommit).toHaveBeenCalledWith('lunch');
      expect(input()).not.toHaveFocus();
    });

    it('Shift+Enter keeps editing, and a multi-line memo commits with its newline', () => {
      const onCommit = vi.fn();
      render(<MemoInput memo={null} onCommit={onCommit} />);
      input().focus();
      expect(fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })).toBe(true);
      expect(onCommit).not.toHaveBeenCalled();
      expect(input()).toHaveFocus();
      fireEvent.change(input(), { target: { value: 'line one\nline two' } });
      fireEvent.blur(input());
      expect(onCommit).toHaveBeenCalledWith('line one\nline two');
    });

    it('grows to fit its content in CSS where the browser supports field-sizing', () => {
      vi.stubGlobal('CSS', { supports: () => true });
      try {
        render(<MemoInput memo={'line one\nline two\nline three'} onCommit={vi.fn()} />);
        expect(input()).toHaveClass('field-sizing-content');
        expect(input().style.height).toBe(''); // no per-row measurement (one reflow per row)
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('measures its height where the browser lacks field-sizing', () => {
      vi.stubGlobal('CSS', { supports: () => false });
      const scrollHeight = vi
        .spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get')
        .mockReturnValue(52);
      try {
        render(<MemoInput memo={'line one\nline two\nline three'} onCommit={vi.fn()} />);
        expect(input().style.height).toBe('52px');
      } finally {
        scrollHeight.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it('wraps a long hint instead of truncating it', () => {
      render(<MemoInput memo="x" onCommit={vi.fn()} hint={{ label: 'bank', value: 'long' }} />);
      const hint = screen.getByText('bank: long');
      expect(hint).not.toHaveClass('truncate');
      expect(hint).toHaveClass('break-words');
    });
  });

  describe('hint — the other memo, one click away', () => {
    it('shows the hint and commits it on "use"', () => {
      const onCommit = vi.fn();
      render(
        <MemoInput
          memo="my note"
          onCommit={onCommit}
          hint={{ label: 'bank', value: 'bank text' }}
        />
      );
      expect(screen.getByText('bank: bank text')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Use bank memo' }));
      expect(onCommit).toHaveBeenCalledWith('bank text');
      expect(input()).toHaveValue('bank text');
    });

    it('"use" during an edit commits ONLY the hint: mousedown is prevented so the field never blurs', () => {
      const onCommit = vi.fn();
      render(
        <MemoInput
          memo="my note"
          onCommit={onCommit}
          hint={{ label: 'bank', value: 'bank text' }}
        />
      );
      fireEvent.change(input(), { target: { value: 'half-typed' } });
      const button = screen.getByRole('button', { name: 'Use bank memo' });
      expect(fireEvent.mouseDown(button)).toBe(false); // default prevented → no blur
      fireEvent.click(button);
      expect(onCommit.mock.calls).toEqual([['bank text']]);
    });

    it('renders no hint without one', () => {
      render(<MemoInput memo="my note" onCommit={vi.fn()} />);
      expect(screen.queryByRole('button')).toBeNull();
    });
  });
});
