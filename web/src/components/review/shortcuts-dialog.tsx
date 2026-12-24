'use client';

import { useEffect, useRef } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface ShortcutEntry {
  keys: string[];
  description: string;
}

const SHORTCUTS: ShortcutEntry[] = [
  { keys: ['j', '↓'], description: 'Next row' },
  { keys: ['k', '↑'], description: 'Previous row' },
  { keys: ['Enter'], description: 'Open category picker' },
  { keys: ['Space'], description: 'Approve / unapprove row' },
  { keys: ['x'], description: 'Ignore / un-ignore row' },
  { keys: ['e'], description: 'Edit payee' },
  { keys: ['m'], description: 'Edit memo' },
  { keys: ['t'], description: 'Make transfer' },
  { keys: ['s'], description: 'Open split editor' },
  { keys: ['Ctrl/⌘', 'F'], description: 'Focus search' },
  { keys: ['Esc'], description: 'Clear row focus / close editor' },
  { keys: ['?'], description: 'Show keyboard shortcuts' },
];

interface ShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ShortcutsDialog({ open, onOpenChange }: ShortcutsDialogProps) {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (!open && wasOpenRef.current) {
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(e) => {
          if (previousFocusRef.current) {
            e.preventDefault();
            previousFocusRef.current.focus();
            previousFocusRef.current = null;
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Navigate and edit review rows without leaving the keyboard.
          </DialogDescription>
        </DialogHeader>
        <dl className="divide-y divide-border text-sm">
          {SHORTCUTS.map((entry) => (
            <div key={entry.description} className="flex items-center justify-between py-2 gap-4">
              <dt className="text-text-secondary">{entry.description}</dt>
              <dd className="flex items-center gap-1 shrink-0" dir="ltr">
                {entry.keys.map((k, i) => (
                  <span key={k} className="inline-flex items-center gap-1">
                    {i > 0 && <span className="text-text-muted text-xs">/</span>}
                    <kbd className="rounded border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-xs text-text-primary">
                      {k}
                    </kbd>
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
