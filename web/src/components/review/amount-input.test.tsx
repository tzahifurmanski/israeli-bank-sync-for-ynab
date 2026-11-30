// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { AmountInput } from './amount-input';

afterEach(() => cleanup());

describe('AmountInput', () => {
  it('renders ltr, right-aligned, tabular-nums with decimal input mode', () => {
    render(<AmountInput value={300000} onChange={vi.fn()} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    expect(input).toHaveAttribute('dir', 'ltr');
    expect(input).toHaveAttribute('inputMode', 'decimal');
    expect(input).toHaveClass('text-right', 'font-mono', 'tabular-nums');
  });

  it('formats an initial milliunit value to 2 decimals', () => {
    render(<AmountInput value={300000} onChange={vi.fn()} label="Amount" />);
    expect(screen.getByLabelText('Amount')).toHaveValue('300.00');
  });

  it('renders empty for a null value', () => {
    render(<AmountInput value={null} onChange={vi.fn()} label="Amount" />);
    expect(screen.getByLabelText('Amount')).toHaveValue('');
  });

  describe('parsing table', () => {
    const cases: Array<[string, number | null]> = [
      ['300', 300000],
      ['300.', 300000],
      ['-', null],
      ['', null],
      ['abc', null],
      ['₪1,234.50', 1234500],
      ['−50', -50000], // U+2212 minus sign
      ['  12.5  ', 12500],
      ['20.09', 20090], // never `Number(x) * 1000` (float garbage regression)
    ];

    it.each(cases)('parses %j to %j', (raw, expected) => {
      const onChange = vi.fn();
      // Seed with a value that formats differently from every `raw` case below (including the
      // empty-string case) so the DOM `change` event always represents a REAL value change —
      // React's change-event tracker skips firing onChange when the input's value is unchanged.
      render(<AmountInput value={999000} onChange={onChange} label="Amount" />);
      fireEvent.change(screen.getByLabelText('Amount'), { target: { value: raw } });
      expect(onChange).toHaveBeenCalledWith(expected);
    });
  });

  it('keeps the raw text visible before blur (no premature reformat)', () => {
    render(<AmountInput value={null} onChange={vi.fn()} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '300.' } });
    expect(input).toHaveValue('300.');
  });

  it('normalizes to 2 decimals on blur', () => {
    render(<AmountInput value={null} onChange={vi.fn()} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '300' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('300.00');
  });

  it('rounds a three-decimal entry to the nearest agora on blur', () => {
    const onChange = vi.fn();
    render(<AmountInput value={null} onChange={onChange} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '300.456' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('300.46');
    expect(onChange).toHaveBeenLastCalledWith(300460);
  });

  it('rounds half an agora away from zero on blur, the same way for a negative amount', () => {
    // Until DECISIONS #136 a negative half agora rounded toward +∞ (-1.005 -> -1.00) while the grid
    // rounded it away from zero; both now use the formatter's rule.
    const onChange = vi.fn();
    render(<AmountInput value={null} onChange={onChange} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '-1.005' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('-1.01');
    expect(onChange).toHaveBeenLastCalledWith(-1010);
  });

  it('shows a seed value the way the grid does, rounded half away from zero, never "-0.00"', () => {
    const { unmount } = render(<AmountInput value={1005} onChange={vi.fn()} label="Amount" />);
    expect(screen.getByLabelText('Amount')).toHaveValue('1.01'); // was "1.00" (toFixed)
    unmount();
    render(<AmountInput value={-4} onChange={vi.fn()} label="Amount" />);
    expect(screen.getByLabelText('Amount')).toHaveValue('0.00'); // was "-0.00"
  });

  it('does not re-emit onChange on blur when nothing needed rounding', () => {
    const onChange = vi.fn();
    render(<AmountInput value={null} onChange={onChange} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '300' } });
    onChange.mockClear();
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('leaves an unparseable value untouched on blur (no crash, no forced reformat)', () => {
    render(<AmountInput value={null} onChange={vi.fn()} label="Amount" />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '-' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('-');
  });
});
