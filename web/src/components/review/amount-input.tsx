'use client';

import { forwardRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { formatAmountForInput, parseAmountText, roundToAgora } from '@sync/money-format';

export interface AmountInputProps {
  /** Milliunits, or `null` while the field is empty/unparseable. */
  value: number | null;
  onChange: (milli: number | null) => void;
  /** Accessible name — this input has no visible `<label>`. */
  label: string;
  id?: string;
  className?: string;
  autoFocus?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
}

/**
 * A milliunit-valued text input. Keeps its OWN internal text buffer (seeded once from `value`)
 * so partial input ("30", "300.", "-") displays exactly as typed instead of round-tripping
 * through a formatted number on every keystroke — only `onBlur` normalizes to 2 decimals (and
 * rounds to the nearest agora, half away from zero). The text, the parsing (`parseAmountText`,
 * which also reads a pasted display amount such as `−₪1,234.50`) and the rounding are
 * `@sync/money-format`'s, the one module that makes amount text (DECISIONS #136). Always `dir="ltr"` / right-aligned / tabular — this table renders
 * Hebrew payees and category names, so `dir="auto"` would misread a value starting with `−`.
 *
 * Deliberately has NO notion of a "parent transaction sign" — it is a plain signed-milliunit
 * field. Any magnitude/sign convention (e.g. a split editor showing outflow lines as bare
 * positive numbers) is the WRAPPING component's job (see `SplitLineRow`).
 */
export const AmountInput = forwardRef<HTMLInputElement, AmountInputProps>(function AmountInput(
  { value, onChange, label, id, className, autoFocus, onKeyDown },
  ref
) {
  const [text, setText] = useState(() => formatAmountForInput(value));

  function handleChange(e: ChangeEvent<HTMLInputElement>) {
    const raw = e.target.value;
    setText(raw);
    onChange(parseAmountText(raw));
  }

  function handleBlur() {
    const milli = parseAmountText(text);
    if (milli === null) return; // leave unparseable text as-is; validation surfaces the problem
    const rounded = roundToAgora(milli);
    setText(formatAmountForInput(rounded));
    if (rounded !== milli) onChange(rounded);
  }

  return (
    <input
      ref={ref}
      id={id}
      aria-label={label}
      type="text"
      inputMode="decimal"
      dir="ltr"
      autoFocus={autoFocus}
      value={text}
      onChange={handleChange}
      onBlur={handleBlur}
      onKeyDown={onKeyDown}
      className={cn(
        'w-28 rounded-md border border-border bg-surface px-2 py-1 text-right text-sm font-mono tabular-nums',
        'focus:outline-none focus:ring-2 focus:ring-primary/50',
        className
      )}
    />
  );
});
