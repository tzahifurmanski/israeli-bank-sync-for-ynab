'use client';

import { useState, useRef, useEffect } from 'react';
import { Pencil, ArrowLeftRight } from 'lucide-react';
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
import { normalizePayeeName, transferPayeeLabel } from '@sync/matcher';
import { pickDirectionalCategory } from '@sync/category-policy';
import { CLEAR_CATEGORY, CLEAR_SPLIT, CLEAR_TRANSFER } from '@sync/splits';
import type { PayeeCategoryMapping, SplitLine } from '@sync/types';
import type { AccountOption } from '@/stores/session-store';

/** Mutually-exclusive update: a payee (+ optional category) OR a transfer (target account). A
 *  split (`splitLines`) is exclusive with a transfer too — see `CLEAR_SPLIT` below — but NOT
 *  with a plain payee rename, which must leave an existing split untouched. */
export interface PayeeAutocompleteUpdate {
  payeeName?: string;
  categoryId?: string | null;
  categoryName?: string | null;
  transferPayeeId?: string | null;
  transferAccountId?: string | null;
  transferAccountName?: string | null;
  splitLines?: SplitLine[] | null;
}

interface PayeeAutocompleteProps {
  sessionId: string;
  rowId: string;
  value: string;
  originalValue: string;
  existingPayees: string[];
  payeeCategoryMap: PayeeCategoryMapping[];
  /** The row's amount (negative = outflow) — selects the payee's same-direction category. */
  amount: number;
  /** Transfer-target accounts. When present, a "Transfer to/from account" group is shown. */
  transferAccounts?: AccountOption[] | undefined;
  /** The row's own account id — excluded from the transfer list (no transfer-to-self). */
  currentAccountId?: string | undefined;
  /** Set by the row when it is a split: renaming the payee must NOT re-attach that payee's
   *  history category (`payeeCategoryMap`'s hint) on top of a split the user just built — doing
   *  so would silently reintroduce a plain `categoryId` alongside (or instead of) the split
   *  lines. The payee name itself is still updated normally. */
  suppressCategoryHint?: boolean | undefined;
  /** Called when the popover opens — used to lazily load transfer accounts on demand
   *  (avoids an op-dependent fetch on every page mount). */
  onOpen?: (() => void) | undefined;
  onUpdate: (updates: PayeeAutocompleteUpdate) => void;
  /** Controlled open state (used by keyboard `e` / `t`). */
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** `'transfer'` restricts the list to transfer target accounts (keyboard `t`). */
  mode?: 'all' | 'transfer' | undefined;
  /** Return focus to the row after selection or Escape. */
  onRestoreFocus?: (() => void) | undefined;
}

export function PayeeAutocomplete({
  value,
  originalValue,
  existingPayees,
  payeeCategoryMap,
  amount,
  transferAccounts = [],
  currentAccountId,
  suppressCategoryHint,
  onOpen,
  onUpdate,
  open: openProp,
  onOpenChange,
  mode = 'all',
  onRestoreFocus,
}: PayeeAutocompleteProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [search, setSearch] = useState('');
  const interactedOutside = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);
  const isOpen = openProp ?? internalOpen;
  const transferOnly = mode === 'transfer';

  const setOpen = (next: boolean) => {
    if (openProp === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  // Clear the search on open so BOTH the transfer accounts and the payees are visible
  // (recognition over recall); the user types to narrow either group.
  useEffect(() => {
    if (isOpen && !wasOpen.current) {
      setSearch('');
      onOpen?.();
      inputRef.current?.focus();
    }
    wasOpen.current = isOpen;
  }, [isOpen, onOpen]);

  // The search and the "Use …" check below compare TEXT the person sees and types, case aside,
  // not payee identity: `normalizePayeeName` would drop a company suffix, so "Cafe Roma Ltd"
  // would hide "Use "Cafe Roma"" and a search for "ltd" would miss it. Identity (which history a
  // payee has) is `categoryFor`'s, by the normalized key.
  const q = search.trim().toLowerCase();
  const filtered = transferOnly
    ? []
    : q
      ? existingPayees.filter((p) => p.toLowerCase().includes(q)).slice(0, 20)
      : existingPayees.slice(0, 20);

  // Transfer targets: never the row's own account; filtered by the same search.
  const filteredAccounts = transferAccounts
    .filter((a) => a.id !== currentAccountId)
    .filter((a) => (q ? a.name.toLowerCase().includes(q) : true));

  /**
   * The payee's category for THIS row — its history in this row's direction, and never an
   * income-only category on an expense. Picking a payee applies a category, so this picker is a
   * second way `Inflow: Ready to Assign` could reach an outflow row; `pickDirectionalCategory`
   * is the same rule the sync-time suggestion uses. See src/sync/category-policy.ts.
   */
  const categoryFor = (payeeName: string) => {
    // The map is keyed by `normalizePayeeName` (case, spacing, quote marks, a company suffix),
    // the same key the sync looks a payee up by (`findPayeeCategory`), so two spellings of one
    // payee find the same history. The original name is tried first, as written in the history.
    const key = normalizePayeeName(payeeName);
    const mapping = payeeCategoryMap.find(
      (m) => m.originalPayeeName === payeeName || m.payeeName === key
    );
    return mapping ? pickDirectionalCategory(mapping, amount) : null;
  };

  const getCategoryHint = (payeeName: string): string | null =>
    categoryFor(payeeName)?.categoryName ?? null;

  const handleSelect = (payeeName: string) => {
    const category = categoryFor(payeeName);
    // Switching to a payee clears any transfer target (mutual exclusivity) — but deliberately
    // NOT the split: a rename must not silently destroy split lines the user just built.
    // `suppressCategoryHint` withholds the payee-history category attach for the same reason —
    // otherwise it would re-plant a plain `categoryId` on top of (or instead of) the split.
    onUpdate({
      payeeName,
      ...CLEAR_TRANSFER,
      ...(category && !suppressCategoryHint
        ? { categoryId: category.categoryId, categoryName: category.categoryName }
        : {}),
    });
    setOpen(false);
  };

  const handleUseTyped = () => {
    if (search.trim()) {
      onUpdate({
        payeeName: search.trim(),
        ...CLEAR_TRANSFER,
      });
      setOpen(false);
    }
  };

  const handleSelectAccount = (account: AccountOption) => {
    // The selection IS the mode switch: become a transfer, drop the category AND any split
    // (a row is exactly one of transfer / split / plain-category — see splits.ts).
    onUpdate({
      payeeName: transferPayeeLabel(account.name),
      transferPayeeId: account.transferPayeeId,
      transferAccountId: account.id,
      transferAccountName: account.name,
      ...CLEAR_CATEGORY,
      ...CLEAR_SPLIT,
    });
    setOpen(false);
  };

  const isDifferent = value !== originalValue;

  return (
    <div className="group">
      <Popover open={isOpen} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            className="text-sm truncate max-w-full text-left flex items-center gap-1"
            dir="auto"
          >
            <span className="truncate">{value}</span>
            <Pencil className="h-3 w-3 text-text-muted opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="w-72 p-0"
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
          <Command shouldFilter={false}>
            <CommandInput
              ref={inputRef}
              placeholder={transferOnly ? 'Search accounts...' : 'Search payees...'}
              value={search}
              onValueChange={setSearch}
            />
            <CommandList>
              <CommandEmpty>{transferOnly ? 'No transfer accounts.' : 'No matches.'}</CommandEmpty>
              {filteredAccounts.length > 0 && (
                <>
                  <CommandGroup heading="Transfer to/from account">
                    {filteredAccounts.map((account) => (
                      <CommandItem
                        key={account.id}
                        value={`transfer:${account.id}`}
                        onSelect={() => handleSelectAccount(account)}
                      >
                        <ArrowLeftRight className="h-3.5 w-3.5 text-text-muted shrink-0" />
                        <span className="truncate" dir="ltr">
                          {account.name}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                  {filtered.length > 0 && <CommandSeparator />}
                </>
              )}
              {filtered.length > 0 && (
                <CommandGroup heading={filteredAccounts.length > 0 ? 'Payees' : undefined}>
                  {filtered.map((payee) => {
                    const hint = getCategoryHint(payee);
                    return (
                      <CommandItem key={payee} value={payee} onSelect={() => handleSelect(payee)}>
                        <div className="flex-1 min-w-0">
                          <span className="truncate block" dir="auto">
                            {payee}
                          </span>
                          {hint && (
                            <span className="text-xs text-text-muted block truncate">{hint}</span>
                          )}
                        </div>
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              )}
              {!transferOnly && search.trim() && !filtered.some((p) => p.toLowerCase() === q) && (
                <>
                  <CommandSeparator />
                  <CommandGroup>
                    <CommandItem onSelect={handleUseTyped}>
                      <span className="text-text-secondary">Use &ldquo;{search.trim()}&rdquo;</span>
                    </CommandItem>
                  </CommandGroup>
                </>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {isDifferent && (
        <div
          className="text-xs text-text-muted mt-0.5 truncate max-w-[190px]"
          dir="auto"
          title={originalValue}
        >
          &larr; {originalValue}
        </div>
      )}
    </div>
  );
}
