'use client';

import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Check, Sparkles } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command';
import { categoryAllowedForAmount, selectableCategories } from '@sync/category-policy';
import type { SyncSessionCategory, CategorySuggestion } from '@sync/types';

interface CategoryPickerProps {
  sessionId: string;
  rowId: string;
  value: string | null;
  valueName: string | null;
  categories: SyncSessionCategory[];
  /** The row's amount (negative = outflow). Gates income-only categories. */
  amount: number;
  suggestion?: CategorySuggestion | null;
  onUpdate: (updates: { categoryId: string; categoryName: string }) => void;
  /** Controlled open state (used by keyboard `Enter`). */
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Return focus to the row after selection or Escape. */
  onRestoreFocus?: (() => void) | undefined;
  /** Replaces the default trigger (the row's category text) — the review's bulk "Set category"
   *  button opens this same picker. Must be one element that forwards its ref and props. */
  trigger?: ReactElement | undefined;
}

/** Shown next to a category the current row's sign forbids. */
const INCOME_ONLY_HINT = 'Income only';

export function CategoryPicker({
  value,
  valueName,
  categories,
  amount,
  suggestion,
  onUpdate,
  open: openProp,
  onOpenChange,
  onRestoreFocus,
  trigger,
}: CategoryPickerProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const interactedOutside = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isOpen = openProp ?? internalOpen;

  const setOpen = (next: boolean) => {
    if (openProp === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [isOpen]);

  // Unassignable internals are dropped outright; income-only ones stay VISIBLE but disabled on an
  // outflow, so it's clear why "Inflow: Ready to Assign" can't be used here rather than it simply
  // vanishing. See src/sync/category-policy.ts.
  const groups = selectableCategories(categories);
  const allowed = (categoryName: string) => categoryAllowedForAmount(categoryName, amount);

  const handleSelect = (categoryId: string, categoryName: string) => {
    onUpdate({ categoryId, categoryName });
    setOpen(false);
  };

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <button
            // A name longer than the cell wraps (min-w-0 lets the flex row shrink to the cell)
            // instead of being cut off or spilling into the next column.
            className="text-sm max-w-full min-w-0 text-left hover:underline flex items-start gap-1"
            dir="auto"
          >
            {valueName ? (
              <>
                {suggestion?.categoryId === value && (
                  <Sparkles className="h-3 w-3 mt-1 text-info shrink-0" />
                )}
                <span className="min-w-0 break-words">{valueName}</span>
              </>
            ) : (
              <span className="text-text-muted italic">Select category...</span>
            )}
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        className="w-80 p-0"
        align="start"
        onOpenAutoFocus={(e) => {
          interactedOutside.current = false;
          e.preventDefault();
          inputRef.current?.focus();
        }}
        onInteractOutside={() => {
          interactedOutside.current = true;
        }}
        onCloseAutoFocus={(e) => {
          if (onRestoreFocus && !interactedOutside.current) {
            e.preventDefault();
            onRestoreFocus();
          }
        }}
      >
        <Command>
          <CommandInput ref={inputRef} placeholder="Search categories..." />
          <CommandList>
            <CommandEmpty>No category found.</CommandEmpty>

            {suggestion &&
              (() => {
                const ok = allowed(suggestion.categoryName);
                return (
                  <>
                    <CommandGroup heading="Suggested">
                      <CommandItem
                        disabled={!ok}
                        onSelect={() =>
                          handleSelect(suggestion.categoryId, suggestion.categoryName)
                        }
                      >
                        <Sparkles className="h-3.5 w-3.5 text-info" />
                        <div className="flex-1 min-w-0">
                          <span className="truncate block">{suggestion.categoryName}</span>
                          <span className="text-xs text-text-muted block truncate">
                            {ok ? suggestion.reason : INCOME_ONLY_HINT}
                          </span>
                        </div>
                        {value === suggestion.categoryId && (
                          <Check className="h-3.5 w-3.5 text-success shrink-0" />
                        )}
                      </CommandItem>
                    </CommandGroup>
                    <CommandSeparator />
                  </>
                );
              })()}

            {groups.map((group) => (
              <CommandGroup key={group.groupId} heading={group.groupName}>
                {group.categories.map((cat) => {
                  // fullName, not name: it carries the group, so the policy can tell YNAB's
                  // internal "Inflow: Ready to Assign" from a user category of the same leaf name.
                  const ok = allowed(cat.fullName);
                  return (
                    <CommandItem
                      key={cat.id}
                      value={cat.id}
                      keywords={[cat.name]}
                      disabled={!ok}
                      onSelect={() => handleSelect(cat.id, cat.fullName)}
                    >
                      <span className="truncate flex-1">{cat.fullName}</span>
                      {!ok && (
                        <span className="text-xs text-text-muted shrink-0">{INCOME_ONLY_HINT}</span>
                      )}
                      {value === cat.id && <Check className="h-3.5 w-3.5 text-success shrink-0" />}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
