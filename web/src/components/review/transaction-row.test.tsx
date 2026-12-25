// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderInTable as renderRow } from '@/test-support/render-in-table';
import {
  candidateRow,
  splitLine,
  RTA_ID,
  RTA_NAME,
  policyCategories,
  itemAt,
} from '@sync/test-support';
import {
  HELD_UNCONFIRMED_NOTE,
  UNCONFIRMED_NOTE,
  DUPLICATE_IMPORT_ID_NOTE,
} from '@sync/review-table-view';
import { normalizeProviderTransaction } from '@sync/matcher';
import type {
  SyncSessionCandidate,
  SyncSessionCategory,
  PayeeCategoryMapping,
  SplitLine,
  SplitSuggestion,
} from '@sync/types';

// Mock the Zustand store so the row renders in isolation. `mocks` is hoisted so
// the vi.mock factory can reference it.
const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
  }),
  store: {
    // Tests assign partial sessions (only the fields the row reads).
    activeSession: null as Record<string, unknown> | null,
    selectedRows: new Set<string>(),
    toggleRowSelection: vi.fn(),
    updateTransaction: vi.fn(),
    transferAccounts: [] as unknown,
    fetchTransferAccounts: vi.fn(),
  },
}));

vi.mock('sonner', () => ({ toast: mocks.toast }));

vi.mock('@/stores/session-store', () => ({
  useSessionStore: (selector: (s: typeof mocks.store) => unknown) => selector(mocks.store),
}));

import { TransactionRow } from './transaction-row';

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Bills',
    categories: [{ id: 'c1', name: 'Groceries', fullName: 'Bills: Groceries' }],
  },
];
const existingPayees = ['סופרפארם'];
const payeeCategoryMap: PayeeCategoryMapping[] = [];

// Almost every test below asserts on this exact default (amount/date/payee/AI-chip source), so
// it's pinned here rather than left to the shared builder's own default.
function makeRow(overrides: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    rowId: 'r1',
    provider: {
      date: '2026-05-31',
      amount: -42.5,
      description: 'SUPER-PHARM TLV',
      type: 'normal',
    },
    payeeName: 'סופרפארם', // Hebrew (RTL)
    categorySuggestion: {
      categoryId: 'c1',
      categoryName: 'Groceries',
      source: 'business_name',
      confidence: 'high',
      reason: 'Matched business name',
    },
    categoryId: 'c1',
    categoryName: 'Groceries',
    ...overrides,
  });
}

const PROPS = {
  focused: false,
  sessionId: 's1',
  provider: 'oneZero',
  categories,
  existingPayees,
  payeeCategoryMap,
};

beforeEach(() => {
  mocks.store.activeSession = null;
  mocks.store.selectedRows = new Set<string>();
  mocks.store.toggleRowSelection.mockClear();
  mocks.store.updateTransaction.mockClear();
  mocks.toast.mockClear();
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
});

afterEach(() => cleanup());

describe('TransactionRow', () => {
  // A picked category spreads to the other rows of the same expense — but only once it is
  // saved (the screen's propagation reads the store), and addressed by session + bare rowId.
  describe('spread on pick', () => {
    it('calls onCategoryPicked with the session and bare rowId after the pick is saved', async () => {
      let save!: (saved: boolean) => void;
      mocks.store.updateTransaction.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          save = resolve;
        })
      );
      const onCategoryPicked = vi.fn();
      renderRow(
        <TransactionRow
          row={makeRow({ categoryId: null, categoryName: null, categorySuggestion: null })}
          {...PROPS}
          gid="s1::r1"
          onCategoryPicked={onCategoryPicked}
        />
      );

      fireEvent.click(screen.getByText('Select category...'));
      fireEvent.click(await screen.findByRole('option', { name: /Groceries/ }));

      expect(mocks.store.updateTransaction).toHaveBeenCalledWith(
        's1',
        'r1',
        expect.objectContaining({ categoryId: 'c1' })
      );
      expect(onCategoryPicked).not.toHaveBeenCalled(); // not before the save lands
      save(true);
      await vi.waitFor(() => expect(onCategoryPicked).toHaveBeenCalledWith('s1', 'r1'));
    });

    // A refused save reverts the row to the category it had, which must not spread.
    it('does not spread when the save was refused', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(false);
      const onCategoryPicked = vi.fn();
      renderRow(
        <TransactionRow
          row={makeRow({ categoryId: null, categoryName: null, categorySuggestion: null })}
          {...PROPS}
          gid="s1::r1"
          onCategoryPicked={onCategoryPicked}
        />
      );

      fireEvent.click(screen.getByText('Select category...'));
      fireEvent.click(await screen.findByRole('option', { name: /Groceries/ }));

      await vi.waitFor(() => expect(mocks.store.updateTransaction).toHaveBeenCalled());
      await Promise.resolve();
      expect(onCategoryPicked).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('offers "Always categorise" after a saved category pick on an uncategorized row', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      renderRow(
        <TransactionRow
          row={makeRow({
            payeeName: 'SUPER-PHARM TLV',
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
          })}
          {...PROPS}
          gid="s1::r1"
        />
      );

      fireEvent.click(screen.getByText('Select category...'));
      fireEvent.click(await screen.findByRole('option', { name: /Groceries/ }));

      await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1));
      const [message, opts] = mocks.toast.mock.calls[0] as [
        string,
        { action?: { label?: string } },
      ];
      expect(message).toBe('Always categorise SUPER-PHARM TLV as Bills: Groceries');
      expect(opts.action?.label).toBe('Always');
    });

    it('does not offer when changing a category suggested by YNAB history', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      renderRow(
        <TransactionRow
          row={makeRow({
            payeeName: 'סופרפארם',
            categoryId: 'c-other',
            categoryName: 'Other',
            categorySuggestion: {
              categoryId: 'c-other',
              categoryName: 'Other',
              source: 'payee_history',
              confidence: 'high',
              reason: 'Previously used',
            },
          })}
          {...PROPS}
          gid="s1::r1"
        />
      );

      fireEvent.click(screen.getByText('Other'));
      fireEvent.click(await screen.findByRole('option', { name: /Groceries/ }));

      await vi.waitFor(() => expect(mocks.store.updateTransaction).toHaveBeenCalled());
      await Promise.resolve();
      expect(mocks.toast).not.toHaveBeenCalled();
    });
  });

  it('renders outflow in neutral ink with a U+2212 minus and a ₪ sign', () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    const amt = screen.getByText('−₪42.50');
    expect(amt).toHaveClass('text-text-primary');
    expect(amt).not.toHaveClass('text-error');
  });

  it('renders inflow in emerald with a + sign', () => {
    renderRow(
      <TransactionRow
        row={makeRow({
          provider: { date: '2026-05-31', amount: 120, description: 'Refund', type: 'normal' },
        })}
        {...PROPS}
      />
    );
    const amt = screen.getByText('+₪120.00');
    expect(amt).toHaveClass('text-success');
  });

  it('formats the date as MM-DD', () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    expect(screen.getByText('05-31')).toBeInTheDocument();
  });

  it('renders the confidence meter with the cf-* level class', () => {
    const { container } = renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    const meter = container.querySelector('.cf-meter');
    expect(meter).toHaveClass('cf-high');
    expect(meter?.querySelectorAll('i')).toHaveLength(3);
  });

  it('renders the provider monogram tile', () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    expect(screen.getByText('OZ')).toHaveClass('mono-tile', 'pv-onezero');
  });

  it('names the account on the monogram tile and shows it when hovered', async () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} accountName="Isracard - 7105 (A)" />);
    const tile = screen.getByRole('img', { name: 'Isracard - 7105 (A)' });
    expect(tile).toHaveTextContent('OZ');
    fireEvent.pointerMove(tile);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Isracard - 7105 (A)');
  });

  it('keeps the monogram tile decorative when no account name is known', () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('OZ')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows the source chip inside the category cell', () => {
    renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    expect(screen.getByText('AI')).toBeInTheDocument();
  });

  it('isolates the payee cell for bidi (unicode-bidi: plaintext)', () => {
    const { container } = renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
    expect(container.querySelector('td[style*="plaintext"]')).toBeTruthy();
  });

  it('enables Approve when a category is set and calls onToggleApprove on click', () => {
    const onToggleApprove = vi.fn();
    renderRow(<TransactionRow row={makeRow()} {...PROPS} onToggleApprove={onToggleApprove} />);
    const approve = screen.getByLabelText('Approve');
    expect(approve).not.toBeDisabled();
    fireEvent.click(approve);
    expect(onToggleApprove).toHaveBeenCalledWith('r1');
  });

  it('disables Approve until a category is set', () => {
    renderRow(
      <TransactionRow row={makeRow({ categoryId: null, categorySuggestion: null })} {...PROPS} />
    );
    expect(screen.getByLabelText('Approve')).toBeDisabled();
  });

  it('disables Approve when the category is income-only on an outflow (the {categories} snapshot is what makes the policy visible)', () => {
    renderRow(
      <TransactionRow
        row={makeRow({ categoryId: RTA_ID, categoryName: RTA_NAME })}
        {...PROPS}
        categories={policyCategories()}
      />
    );
    expect(screen.getByLabelText('Approve')).toBeDisabled();
  });

  it('shows an active green Approve button for approved rows', () => {
    renderRow(<TransactionRow row={makeRow({ reviewStatus: 'approved' })} {...PROPS} />);
    const btn = screen.getByLabelText('Unapprove');
    expect(btn).toHaveClass('bg-success');
  });

  it('falls back to activeSession for data when props are absent', () => {
    mocks.store.activeSession = {
      provider: 'max',
      ynabAccountName: 'Max - 7102',
      categories,
      existingPayees,
      payeeCategoryMap,
    };
    // No categories/existingPayees/payeeCategoryMap/provider props.
    renderRow(<TransactionRow row={makeRow()} focused={false} sessionId="s1" />);
    // CategoryPicker (Groceries) + PayeeAutocomplete (Hebrew payee) render from the store.
    expect(screen.getByText('Groceries')).toBeInTheDocument();
    expect(screen.getByText('סופרפארם')).toBeInTheDocument();
    // provider tile resolves from the session ("max" → MX).
    expect(screen.getByText('MX')).toHaveClass('mono-tile', 'pv-max');
    // …and so does the account name it is labelled with.
    expect(screen.getByRole('img', { name: 'Max - 7102' })).toHaveTextContent('MX');
  });

  describe('gid seam', () => {
    it('uses the bare rowId for data-row-id, selection, and callbacks when gid is omitted', () => {
      const onToggleApprove = vi.fn();
      const { container } = renderRow(
        <TransactionRow row={makeRow()} {...PROPS} onToggleApprove={onToggleApprove} />
      );
      expect(container.querySelector('tr')).toHaveAttribute('data-row-id', 'r1');
      fireEvent.click(screen.getByRole('checkbox'));
      expect(mocks.store.toggleRowSelection).toHaveBeenCalledWith('r1');
      fireEvent.click(screen.getByLabelText('Approve'));
      expect(onToggleApprove).toHaveBeenCalledWith('r1');
    });

    it('uses the composite gid for data-row-id, selection, and callbacks when provided', () => {
      const onToggleApprove = vi.fn();
      const onToggleSkip = vi.fn();
      mocks.store.selectedRows = new Set<string>(['s1::r1']);
      const { container } = renderRow(
        <TransactionRow
          row={makeRow()}
          {...PROPS}
          gid="s1::r1"
          onToggleApprove={onToggleApprove}
          onToggleSkip={onToggleSkip}
        />
      );
      expect(container.querySelector('tr')).toHaveAttribute('data-row-id', 's1::r1');
      // checkbox reads selection by gid
      expect(screen.getByRole('checkbox')).toBeChecked();
      fireEvent.click(screen.getByRole('checkbox'));
      expect(mocks.store.toggleRowSelection).toHaveBeenCalledWith('s1::r1');
      fireEvent.click(screen.getByLabelText('Approve'));
      expect(onToggleApprove).toHaveBeenCalledWith('s1::r1');
      fireEvent.click(screen.getByLabelText('Ignore'));
      expect(onToggleSkip).toHaveBeenCalledWith('s1::r1');
    });

    it('still edits via sessionId + bare rowId (not gid) so the store routes by session', () => {
      mocks.store.activeSession = { provider: 'max', categories, existingPayees, payeeCategoryMap };
      renderRow(<TransactionRow row={makeRow({ memo: null })} {...PROPS} gid="s1::r1" />);
      const memo = screen.getByPlaceholderText('Add memo...');
      fireEvent.change(memo, { target: { value: 'lunch' } });
      fireEvent.blur(memo);
      expect(mocks.store.updateTransaction).toHaveBeenCalledWith('s1', 'r1', { memo: 'lunch' });
    });
  });

  // A row marked as an inter-account transfer takes no category: the picker is replaced
  // by a locked "Transfer · N/A" pill and Approve is enabled without a category.
  describe('transfer rows', () => {
    const transferRow = () =>
      makeRow({
        payeeName: 'Transfer : Checking - One Zero',
        transferPayeeId: 'tp-oz',
        transferAccountId: 'acct-oz',
        transferAccountName: 'Checking - One Zero',
        categoryId: null,
        categoryName: null,
        categorySuggestion: null,
      });

    it('shows a locked "Transfer · N/A" category instead of the picker', () => {
      renderRow(<TransactionRow row={transferRow()} {...PROPS} />);
      expect(screen.getByText('Transfer · N/A')).toBeInTheDocument();
      expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
    });

    it('keeps Approve enabled without a category (transfers need none)', () => {
      renderRow(<TransactionRow row={transferRow()} {...PROPS} />);
      expect(screen.getByLabelText('Approve')).not.toBeDisabled();
    });
  });

  it.each(['category', 'payee'] as const)(
    'keeps focus in a memo clicked outside the %s picker',
    async (kind) => {
      renderRow(<TransactionRow row={makeRow()} editorRequest={{ key: 'r1', kind }} {...PROPS} />);
      await screen.findByRole('dialog');
      const memo = screen.getByPlaceholderText('Add memo...');
      fireEvent.pointerDown(memo);
      memo.focus();
      fireEvent.click(memo);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // Radix dispatches close autofocus on the next tick after unmount.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(memo).toHaveFocus();
    }
  );

  // The split editor integration. `row.provider.amount` is -42.5 (makeRow's default),
  // i.e. -42500 milliunits — every split below sums to exactly that.
  describe('splits', () => {
    function line(overrides: Partial<SplitLine> = {}): SplitLine {
      return splitLine({
        lineId: 'sl-1',
        amount: -30000,
        categoryId: 'c1',
        categoryName: 'Groceries',
        ...overrides,
      });
    }

    const balancedLines: SplitLine[] = [
      line({ lineId: 'sl-1', amount: -30000 }),
      line({ lineId: 'sl-2', amount: -12500 }),
    ];

    // Balanced (sums to -42500) but line 2 has no category — incomplete.
    const incompleteLines: SplitLine[] = [
      line({ lineId: 'sl-1', amount: -20000 }),
      line({ lineId: 'sl-2', amount: -22500, categoryId: null, categoryName: null }),
    ];

    const suggestion: SplitSuggestion = {
      lines: balancedLines,
      source: 'payee_split_history',
      confidence: 'high',
      reason: 'Usually split this way',
      templateTotal: -42500,
    };

    it('drops the "Needs category" chip once the row carries a split', () => {
      // A decided split IS the categorization. Leaving the chip up made an approved,
      // balanced split row still advertise "Needs category" — spotted on a split
      // −412.36 row. Transfers already suppress it for the same reason.
      renderRow(
        <TransactionRow
          row={makeRow({
            splitLines: balancedLines,
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText('Needs category')).not.toBeInTheDocument();
    });

    it('keeps the "Needs category" chip for a row that only has a split SUGGESTION', () => {
      // Nothing has been decided yet here, so the row genuinely still needs one.
      renderRow(
        <TransactionRow
          row={makeRow({
            splitSuggestion: suggestion,
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
          })}
          {...PROPS}
        />
      );
      expect(screen.getByText('Needs category')).toBeInTheDocument();
    });

    it('shows the editable Split pill in place of the category picker', () => {
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      expect(screen.getByRole('button', { name: /Split · 2 lines/ })).toBeInTheDocument();
      expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
    });

    it('enables Approve for a balanced split even though categoryId is null', () => {
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      expect(screen.getByLabelText('Approve')).not.toBeDisabled();
    });

    it('disables Approve for an incomplete split (a line is missing its category)', () => {
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: incompleteLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      expect(screen.getByLabelText('Approve')).toBeDisabled();
    });

    it('disables Approve for a row that only carries a splitSuggestion (no decision yet)', () => {
      renderRow(
        <TransactionRow
          row={makeRow({
            splitSuggestion: suggestion,
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
          })}
          {...PROPS}
        />
      );
      expect(screen.getByLabelText('Approve')).toBeDisabled();
    });

    it('clicking the Split pill opens the editor as a sibling <tr> (column parity: colspan=9)', () => {
      const { container } = renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: /Split · 2 lines/ }));
      const rows = container.querySelectorAll('tbody > tr');
      expect(rows).toHaveLength(2);
      expect(rows[1]?.querySelector('td')).toHaveAttribute('colspan', '9');
    });

    it('Enter opens the editor for an existing split', () => {
      const { container } = renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
          editorRequest={{ key: 'r1', kind: 'category' }}
        />
      );
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(2);
    });

    it('consumes the matching editor request once', () => {
      const onEditorRequestConsumed = vi.fn();
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
          editorRequest={{ key: 'r1', kind: 'category' }}
          onEditorRequestConsumed={onEditorRequestConsumed}
        />
      );
      expect(onEditorRequestConsumed).toHaveBeenCalledTimes(1);
    });

    it('opens the category picker without a split editor on a plain row', async () => {
      const { container } = renderRow(
        <TransactionRow
          row={makeRow()}
          {...PROPS}
          editorRequest={{ key: 'r1', kind: 'category' }}
        />
      );
      expect(await screen.findByPlaceholderText('Search categories...')).toHaveFocus();
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
    });

    it('Save persists splitLines and clears category + transfer', () => {
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: /Split · 2 lines/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Save split' }));
      expect(mocks.store.updateTransaction).toHaveBeenCalledWith(
        's1',
        'r1',
        expect.objectContaining({
          categoryId: null,
          categoryName: null,
          transferPayeeId: null,
          transferAccountId: null,
          transferAccountName: null,
        })
      );
      const updates = mocks.store.updateTransaction.mock.calls[0]?.[2];
      expect(updates.splitLines).toHaveLength(2);
    });

    it('keyboard containment: row-nav keys pressed inside the open editor never reach the window listener (§7)', () => {
      const windowHandler = vi.fn();
      window.addEventListener('keydown', windowHandler);
      renderRow(
        <TransactionRow
          row={makeRow({ splitLines: balancedLines, categoryId: null, categoryName: null })}
          {...PROPS}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: /Split · 2 lines/ }));
      const save = screen.getByRole('button', { name: 'Save split' });
      for (const key of [' ', 'Enter', 'x', 'j', 'k', 'e', 'ArrowUp', 'ArrowDown']) {
        fireEvent.keyDown(save, { key });
      }
      expect(windowHandler).not.toHaveBeenCalled();
      window.removeEventListener('keydown', windowHandler);
    });

    it('two rows sharing the same rowId but different gid expand independently (aggregated-table guard)', () => {
      const { container } = renderRow(
        <>
          <TransactionRow
            row={makeRow({
              rowId: 'new-1',
              payeeName: 'Row One',
              splitLines: balancedLines,
              categoryId: null,
              categoryName: null,
            })}
            {...PROPS}
            gid="s1::new-1"
          />
          <TransactionRow
            row={makeRow({
              rowId: 'new-1',
              payeeName: 'Row Two',
              splitLines: balancedLines,
              categoryId: null,
              categoryName: null,
            })}
            {...PROPS}
            gid="s2::new-1"
          />
        </>
      );
      const pills = screen.getAllByRole('button', { name: /Split · 2 lines/ });
      expect(pills).toHaveLength(2);
      fireEvent.click(itemAt(pills, 0));
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(3);
      expect(container.querySelectorAll('[data-split-editor-for]')).toHaveLength(1);
      fireEvent.click(itemAt(pills, 1));
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(4);
      expect(container.querySelectorAll('[data-split-editor-for]')).toHaveLength(2);
    });
  });

  it('resyncs the memo input when row.memo changes underneath it (Undo, propagation, refetch)', () => {
    const { rerender } = renderRow(<TransactionRow row={makeRow({ memo: 'a' })} {...PROPS} />);
    expect(screen.getByPlaceholderText('Add memo...')).toHaveValue('a');
    rerender(
      <TooltipProvider>
        <table>
          <tbody>
            <TransactionRow row={makeRow({ memo: 'b' })} {...PROPS} />
          </tbody>
        </table>
      </TooltipProvider>
    );
    expect(screen.getByPlaceholderText('Add memo...')).toHaveValue('b');
  });

  describe('category-source chip derives from the LIVE category (dress-rehearsal bug)', () => {
    it('shows Manual, not "Needs category", once a category is picked with no suggestion', () => {
      // The Employer row: user picked a category on a suggestion-less row and the chip stayed
      // "Needs category" forever (it read only categorySuggestion.source).
      renderRow(
        <TransactionRow
          row={makeRow({ categoryId: 'c1', categoryName: 'Groceries', categorySuggestion: null })}
          {...PROPS}
        />
      );
      expect(screen.queryByText('Needs category')).not.toBeInTheDocument();
      expect(screen.getByText('Manual')).toBeInTheDocument();
    });

    it('shows Manual, not the stale suggestion chip, after the user overrides the suggestion', () => {
      // The mirror bug: the מקס row kept its "History" chip (+ stale tooltip) after the
      // user hand-picked a different category.
      renderRow(
        <TransactionRow
          row={makeRow({
            categoryId: 'c-other',
            categoryName: 'Credit Card Payments',
            categorySuggestion: {
              categoryId: 'c1',
              categoryName: 'Groceries',
              source: 'payee_history',
              confidence: 'high',
              reason: 'Learned alias',
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText('History')).not.toBeInTheDocument();
      expect(screen.getByText('Manual')).toBeInTheDocument();
    });

    it('keeps the suggestion chip while the row still carries the suggested category', () => {
      renderRow(
        <TransactionRow
          row={makeRow({
            categoryId: 'c1',
            categoryName: 'Groceries',
            categorySuggestion: {
              categoryId: 'c1',
              categoryName: 'Groceries',
              source: 'payee_history',
              confidence: 'high',
              reason: 'Used before',
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.getByText('History')).toBeInTheDocument();
    });
  });

  describe("an agent's proposal (review MCP server, DECISIONS #131)", () => {
    const agentRow = (overrides: Partial<SyncSessionCandidate> = {}) =>
      makeRow({
        payeeName: 'Example Market',
        agentPayee: { value: 'Example Market', reason: 'Same chain as row 3' },
        memo: 'weekly shop',
        agentMemo: { value: 'weekly shop', reason: 'Usual memo' },
        categoryId: 'c1',
        categoryName: 'Bills: Groceries',
        categorySuggestion: {
          categoryId: 'c1',
          categoryName: 'Bills: Groceries',
          source: 'agent',
          confidence: 'low',
          reason: 'Supermarket',
        },
        ...overrides,
      });

    it('shows a neutral Agent chip on the payee, the category and the memo the agent proposed', () => {
      renderRow(<TransactionRow row={agentRow()} {...PROPS} />);
      expect(screen.getAllByText('Agent')).toHaveLength(3);
      expect(screen.getAllByTestId('agent-proposal-chip')).toHaveLength(2);
    });

    it('drops each chip once a person changed that field', () => {
      renderRow(
        <TransactionRow
          row={agentRow({ payeeName: 'Corner Shop', memo: 'edited', categoryId: 'c2' })}
          {...PROPS}
        />
      );
      expect(screen.queryByText('Agent')).not.toBeInTheDocument();
      expect(screen.getByText('Manual')).toBeInTheDocument();
    });

    it('shows no Agent chip on a row no agent touched', () => {
      renderRow(<TransactionRow row={makeRow()} {...PROPS} />);
      expect(screen.queryByText('Agent')).not.toBeInTheDocument();
    });
  });

  describe('import outcome note', () => {
    it('shows why an approved row without an import id was held back after an unanswered import', () => {
      // makeRow's bank row has no identifier, so it has no import id.
      renderRow(
        <TransactionRow
          row={makeRow({ reviewStatus: 'approved', createOutcomeUnknown: true })}
          {...PROPS}
        />
      );
      expect(screen.getByText(HELD_UNCONFIRMED_NOTE)).toBeInTheDocument();
    });

    it('says to import again (not "held back") when the same row has an import id, and nothing for an ordinary row', () => {
      const { unmount } = renderRow(
        <TransactionRow
          row={makeRow({
            reviewStatus: 'approved',
            createOutcomeUnknown: true,
            provider: { ...makeRow().provider, identifier: '9001' },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(HELD_UNCONFIRMED_NOTE)).not.toBeInTheDocument();
      expect(screen.getByText(UNCONFIRMED_NOTE)).toBeInTheDocument();
      unmount();

      renderRow(<TransactionRow row={makeRow({ reviewStatus: 'approved' })} {...PROPS} />);
      expect(screen.queryByText(HELD_UNCONFIRMED_NOTE)).not.toBeInTheDocument();
      expect(screen.queryByText(UNCONFIRMED_NOTE)).not.toBeInTheDocument();
    });

    it.each([
      ['without an import id', undefined],
      ['with an import id', '9001'],
    ])(
      'shows an unconfirmed row %s as not editable: payee, category and memo are plain text',
      (_label, identifier) => {
        renderRow(
          <TransactionRow
            row={makeRow({
              reviewStatus: 'approved',
              createOutcomeUnknown: true,
              memo: 'note',
              provider: { ...makeRow().provider, ...(identifier ? { identifier } : {}) },
            })}
            {...PROPS}
          />
        );
        expect(screen.getByText('סופרפארם').closest('button')).toBeNull();
        expect(screen.getByText('Groceries').closest('button')).toBeNull();
        expect(screen.queryByPlaceholderText('Add memo...')).not.toBeInTheDocument();
        expect(screen.getByText('note')).toBeInTheDocument();
        // Its review status can still change.
        expect(screen.getByLabelText('Unapprove')).not.toBeDisabled();
        expect(screen.getByLabelText('Ignore')).toBeInTheDocument();
      }
    );

    it('keeps an ordinary approved row editable', () => {
      renderRow(<TransactionRow row={makeRow({ reviewStatus: 'approved' })} {...PROPS} />);
      expect(screen.getByPlaceholderText('Add memo...')).toBeInTheDocument();
      expect(screen.getByText('Groceries').closest('button')).not.toBeNull();
    });

    it('explains a row the import skipped because YNAB already has its import id', () => {
      renderRow(
        <TransactionRow
          row={makeRow({ reviewStatus: 'skipped', duplicateImportId: true })}
          {...PROPS}
        />
      );
      expect(screen.getByText(DUPLICATE_IMPORT_ID_NOTE)).toBeInTheDocument();
    });

    it('shows no duplicate note on a row the user Ignored', () => {
      renderRow(<TransactionRow row={makeRow({ reviewStatus: 'skipped' })} {...PROPS} />);
      expect(screen.queryByText(DUPLICATE_IMPORT_ID_NOTE)).not.toBeInTheDocument();
    });
  });

  describe('read-only: no control the server would refuse', () => {
    /** Nothing on the row can be edited, approved, ignored or selected. */
    const expectNoControls = () => {
      expect(screen.getByText('סופרפארם').closest('button')).toBeNull();
      expect(screen.getByText('Groceries').closest('button')).toBeNull();
      expect(screen.queryByPlaceholderText('Add memo...')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Approve')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Unapprove')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Ignore')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Un-ignore')).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox')).toBeDisabled();
    };

    it.each([
      ['pending', 'Not triaged'],
      ['skipped', 'Ignored'],
      ['approved', 'Not imported'],
    ] as const)(
      'a %s row of a finished review shows its fields as text and says "%s"',
      (reviewStatus, label) => {
        renderRow(
          <TransactionRow row={makeRow({ reviewStatus, memo: 'note' })} readOnly {...PROPS} />
        );
        expectNoControls();
        expect(screen.getByText('note')).toBeInTheDocument();
        expect(screen.getByText(label)).toBeInTheDocument();
      }
    );

    it('an imported row is read-only in an open review too', () => {
      renderRow(<TransactionRow row={makeRow({ reviewStatus: 'imported' })} {...PROPS} />);
      expectNoControls();
      expect(screen.getByText('Imported')).toBeInTheDocument();
    });

    it('never opens the split editor from the keyboard on a read-only row', () => {
      const splitRow = (reviewStatus: 'imported' | 'pending') =>
        makeRow({
          reviewStatus,
          categoryId: null,
          categoryName: null,
          splitLines: [splitLine({ categoryId: 'c1', amount: -42500 })],
        });
      // The same seam opens the editor on an open row (a second <tr>)…
      const open = renderRow(
        <TransactionRow
          row={splitRow('pending')}
          editorRequest={{ key: 'r1', kind: 'category' }}
          {...PROPS}
        />
      );
      expect(open.container.querySelectorAll('tbody > tr')).toHaveLength(2);
      open.unmount();
      // …and not on an imported one.
      const { container } = renderRow(
        <TransactionRow
          row={splitRow('imported')}
          editorRequest={{ key: 'r1', kind: 'category' }}
          {...PROPS}
        />
      );
      expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
    });

    it('opens category, payee, transfer, memo, and split editors on editorRequest, and ignores them when read-only', async () => {
      const cat = renderRow(
        <TransactionRow
          row={makeRow()}
          editorRequest={{ key: 'r1', kind: 'category' }}
          {...PROPS}
        />
      );
      expect(await screen.findByPlaceholderText('Search categories...')).toHaveFocus();
      cat.unmount();

      const payee = renderRow(
        <TransactionRow row={makeRow()} editorRequest={{ key: 'r1', kind: 'payee' }} {...PROPS} />
      );
      expect(await screen.findByPlaceholderText('Search payees...')).toHaveFocus();
      payee.unmount();

      const xfer = renderRow(
        <TransactionRow
          row={makeRow()}
          editorRequest={{ key: 'r1', kind: 'transfer' }}
          {...PROPS}
        />
      );
      expect(await screen.findByPlaceholderText('Search accounts...')).toHaveFocus();
      xfer.unmount();

      const memo = renderRow(
        <TransactionRow row={makeRow()} editorRequest={{ key: 'r1', kind: 'memo' }} {...PROPS} />
      );
      expect(screen.getByPlaceholderText('Add memo...')).toHaveFocus();
      memo.unmount();

      const split = renderRow(
        <TransactionRow row={makeRow()} editorRequest={{ key: 'r1', kind: 'split' }} {...PROPS} />
      );
      const editor = screen.getByRole('group', { name: /^Split / });
      expect(editor).toHaveFocus();
      fireEvent.keyDown(editor, { key: 'Escape' });
      expect(editor).not.toBeInTheDocument();
      expect(screen.getByRole('row')).toHaveFocus();
      split.unmount();

      for (const kind of ['category', 'payee', 'transfer', 'memo', 'split'] as const) {
        const ro = renderRow(
          <TransactionRow
            row={makeRow({ reviewStatus: 'imported' })}
            editorRequest={{ key: 'r1', kind }}
            {...PROPS}
          />
        );
        expect(ro.container.querySelectorAll('tbody > tr')).toHaveLength(1);
        expect(screen.queryByPlaceholderText('Search categories...')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('Search payees...')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('Search accounts...')).not.toBeInTheDocument();
        ro.unmount();
      }
    });
  });

  describe('original currency/amount and instalments', () => {
    it('shows both amounts inside dir="ltr" for a real foreign-currency scraper row shape', () => {
      // Real max/isracard foreign-currency row shape with invented values:
      const provider = normalizeProviderTransaction({
        type: 'normal',
        date: '2026-06-10T21:00:00.000Z',
        processedDate: '2026-07-02T21:00:00.000Z',
        originalAmount: -40,
        originalCurrency: 'USD',
        chargedAmount: -146.8,
        chargedCurrency: 'ILS',
        description: 'CLOUDFLARE',
        status: 'completed',
        identifier: '998877',
      });
      renderRow(<TransactionRow row={makeRow({ provider })} {...PROPS} />);
      const charged = screen.getByText('−₪146.80');
      const original = screen.getByText('USD 40.00');
      expect(charged).toBeInTheDocument();
      expect(original).toBeInTheDocument();
      expect(original.closest('[dir="ltr"]')).not.toBeNull();
    });

    it('shows instalment position "4 of 12"', () => {
      renderRow(
        <TransactionRow
          row={makeRow({
            provider: {
              ...makeRow().provider,
              type: 'installments',
              installments: { number: 4, total: 12 },
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.getByText('4 of 12')).toBeInTheDocument();
    });

    it('does not show original amount when it matches the charged ILS amount', () => {
      renderRow(
        <TransactionRow
          row={makeRow({
            provider: {
              ...makeRow().provider,
              amount: -42.5,
              originalAmount: -42.5,
              originalCurrency: 'ILS',
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(/ILS/)).not.toBeInTheDocument();
    });

    it('offers a Details memo hint only when detailsInMemo is enabled', () => {
      const row = makeRow({
        provider: {
          ...makeRow().provider,
          amount: -146.8,
          originalAmount: -40,
          originalCurrency: 'USD',
        },
        memo: null,
      });
      const off = renderRow(<TransactionRow row={row} {...PROPS} />);
      expect(screen.queryByLabelText('Use Details memo')).not.toBeInTheDocument();
      off.unmount();

      renderRow(<TransactionRow row={row} detailsInMemo {...PROPS} />);
      expect(screen.getByLabelText('Use Details memo')).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('Use Details memo'));
      expect(mocks.store.updateTransaction).toHaveBeenCalledWith('s1', 'r1', {
        memo: 'USD 40.00',
      });
    });
  });
});
