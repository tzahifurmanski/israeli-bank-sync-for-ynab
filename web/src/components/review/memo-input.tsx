'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

interface MemoInputProps {
  /** The row's memo as the store has it. */
  memo: string | null | undefined;
  /** Called on blur with the trimmed draft (null for empty) — only when it differs from `memo`. */
  onCommit: (memo: string | null) => void;
  /** Another memo worth one click (a pending row's bank or YNAB memo) — shown beneath the field
   *  with a "use" button that commits it. */
  hint?: { label: string; value: string } | null;
  /** Ref to the textarea so the keyboard `m` shortcut can focus it. */
  inputRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  /** Called when Enter or Escape exits the memo field so focus can return to the row. */
  onExitFocus?: (() => void) | undefined;
}

/**
 * The row memo field, shared by both review row components. Keeps a local draft while
 * typing and commits on blur (trimmed, null for empty, only when it differs from the store).
 * Resyncs from `memo` whenever the store's value changes underneath it — today that is this
 * field's own PATCH failing (the store reverts to the saved value and the notification strip
 * says why) — unless the draft has been edited and not yet committed: focus alone is not an
 * edit, so an untouched field follows the store even while focused.
 *
 * A one-row textarea that grows with its content, so a long or multi-line memo is shown whole
 * instead of scrolled out of a one-line input. Enter commits (blurs); Shift+Enter is a newline.
 */
const supportsFieldSizing = () =>
  typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content') === true;

export function MemoInput({ memo, onCommit, hint, inputRef, onExitFocus }: MemoInputProps) {
  const [draft, setDraft] = useState(memo ?? '');
  // True from the first keystroke until blur — the one state the store must not overwrite.
  const dirty = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  const assignRef = (el: HTMLTextAreaElement | null) => {
    fieldRef.current = el;
    if (inputRef) inputRef.current = el;
  };

  // `field-sizing-content` grows the field in CSS. Only a browser without it (Firefox today)
  // measures here: reset first so the field also shrinks when text is deleted.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el || supportsFieldSizing()) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  useEffect(() => {
    if (!dirty.current) setDraft(memo ?? '');
  }, [memo]);

  const field = (
    <textarea
      ref={assignRef}
      rows={1}
      value={draft}
      placeholder="Add memo..."
      dir="auto"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
          onExitFocus?.();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.blur();
          onExitFocus?.();
        }
      }}
      onChange={(e) => {
        dirty.current = true;
        setDraft(e.target.value);
      }}
      onBlur={() => {
        dirty.current = false;
        const val = draft.trim() || null;
        if (val !== (memo ?? null)) onCommit(val);
      }}
      className="block w-full field-sizing-content resize-none overflow-hidden text-xs bg-transparent border-0 border-b border-transparent hover:border-border focus:border-primary focus:outline-none px-1 py-0.5 placeholder:text-text-muted/50"
    />
  );
  if (!hint) return field;
  return (
    <div className="flex flex-col gap-0.5">
      {field}
      <div className="flex items-start gap-1 px-1 text-[10px] text-text-muted">
        <span className="min-w-0 whitespace-pre-wrap break-words" dir="auto" title={hint.value}>
          {hint.label}: {hint.value}
        </span>
        <button
          type="button"
          className="shrink-0 underline hover:text-text-secondary"
          aria-label={`Use ${hint.label} memo`}
          // Keep focus in the field: a blur here would commit the half-typed draft as a
          // second PATCH racing the hint's.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            dirty.current = false;
            setDraft(hint.value);
            onCommit(hint.value);
          }}
        >
          use
        </button>
      </div>
    </div>
  );
}
