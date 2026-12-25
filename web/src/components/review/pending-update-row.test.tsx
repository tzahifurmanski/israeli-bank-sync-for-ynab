// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { screen, cleanup, fireEvent } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderInTable as renderRow } from '@/test-support/render-in-table';
import {
  pendingRow,
  subTx,
  splitLine,
  RTA_ID,
  RTA_NAME,
  policyCategories,
  itemAt,
} from '@sync/test-support';
import type {
  SyncSessionPendingUpdate,
  SyncSessionCategory,
  PayeeCategoryMapping,
  SplitLine,
  YnabSubTransaction,
} from '@sync/types';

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

import { PendingUpdateRow } from './pending-update-row';

// Most tests below assert on this exact default (amount/dates/payee/rowId), so it's pinned
// here rather than left to the shared builder's own default.
function makePending(overrides: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return pendingRow({
    rowId: 'p1',
    provider: { date: '2026-05-20', amount: -88, description: 'פוקס', type: 'normal' },
    ynabTransaction: {
      id: 'y1',
      date: '2026-05-19',
      amount: -88000,
      payee_name: 'פוקס',
      memo: null,
      import_id: null,
    },
    payeeName: 'פוקס',
    categoryName: 'Clothing',
    ...overrides,
  });
}

const PROPS = { focused: false, sessionId: 's1', provider: 'visaCal' };

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Bills',
    categories: [{ id: 'c1', name: 'Clothing', fullName: 'Bills: Clothing' }],
  },
];
const existingPayees = ['פוקס'];
const payeeCategoryMap: PayeeCategoryMapping[] = [];
const PROPS_DATA = { ...PROPS, categories, existingPayees, payeeCategoryMap };

beforeEach(() => {
  mocks.store.activeSession = null;
  mocks.store.selectedRows = new Set<string>();
  mocks.store.toggleRowSelection.mockClear();
  mocks.store.updateTransaction.mockClear();
});

afterEach(() => cleanup());

describe('PendingUpdateRow', () => {
  it('renders exactly 9 cells (column parity with the new-transaction row)', () => {
    const { container } = renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
    const firstRow = container.querySelector('tbody > tr');
    expect(firstRow?.querySelectorAll('td')).toHaveLength(9);
  });

  it('names the account on the monogram tile and shows it when hovered', async () => {
    renderRow(<PendingUpdateRow row={makePending()} {...PROPS} accountName="Visa Cal - 7103" />);
    const tile = screen.getByRole('img', { name: 'Visa Cal - 7103' });
    expect(tile).toHaveTextContent('CAL');
    fireEvent.pointerMove(tile);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Visa Cal - 7103');
  });

  it('keeps the monogram tile decorative when no account name is known', () => {
    renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('CAL')).toHaveAttribute('aria-hidden', 'true');
  });

  it('takes the account name from the active session when no prop is passed', () => {
    mocks.store.activeSession = { provider: 'visaCal', ynabAccountName: 'Visa Cal - 7104' };
    renderRow(<PendingUpdateRow row={makePending()} focused={false} sessionId="s1" />);
    expect(screen.getByRole('img', { name: 'Visa Cal - 7104' })).toHaveTextContent('CAL');
  });

  it('formats the date as MM-DD and the amount with a signed ₪', () => {
    renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
    expect(screen.getByText('05-20')).toBeInTheDocument();
    expect(screen.getByText('−₪88.00')).toBeInTheDocument();
  });

  // Both page handlers (`handleToggleApprove` on /session/[id] and /review) ignore the click
  // unless `rowIsApprovable(row, { categories })` — so an ENABLED button on such a row was a dead
  // click. The button now mirrors the new-transaction row's gate.
  it('disables Approve on a pending row that is not approvable (no category, no lock, no split, no transfer)', () => {
    renderRow(<PendingUpdateRow row={makePending()} {...PROPS_DATA} />);
    expect(screen.getByLabelText('Approve')).toBeDisabled();
  });

  it('keeps Approve enabled for a categoryLocked row with no category (an existing split’s payee/memo update)', () => {
    renderRow(<PendingUpdateRow row={makePending({ categoryLocked: true })} {...PROPS_DATA} />);
    expect(screen.getByLabelText('Approve')).not.toBeDisabled();
  });

  it('keeps Approve enabled once the row has a category', () => {
    renderRow(<PendingUpdateRow row={makePending({ categoryId: 'c1' })} {...PROPS_DATA} />);
    expect(screen.getByLabelText('Approve')).not.toBeDisabled();
  });

  it('keeps Unapprove enabled on an approved row so it can always be un-approved', () => {
    renderRow(<PendingUpdateRow row={makePending({ reviewStatus: 'approved' })} {...PROPS_DATA} />);
    expect(screen.getByLabelText('Unapprove')).not.toBeDisabled();
  });

  it('disables Approve when the category is income-only on an outflow (the {categories} snapshot is what makes the policy visible)', () => {
    renderRow(
      <PendingUpdateRow
        row={makePending({ categoryId: RTA_ID, categoryName: RTA_NAME })}
        {...PROPS_DATA}
        categories={policyCategories()}
      />
    );
    expect(screen.getByLabelText('Approve')).toBeDisabled();
  });

  it('renders the "Needs category" chip when there is no suggestion', () => {
    renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
    expect(screen.getByText('Needs category')).toBeInTheDocument();
  });

  it('flips the chip to Manual once a category is picked with no suggestion (dress-rehearsal bug)', () => {
    // The chip must derive from the LIVE categoryId, not the immutable suggestion — a
    // hand-categorized row used to advertise "Needs category" forever.
    renderRow(
      <PendingUpdateRow
        row={makePending({ categoryId: 'c1', categoryName: 'Clothing' })}
        {...PROPS}
      />
    );
    expect(screen.queryByText('Needs category')).not.toBeInTheDocument();
    expect(screen.getByText('Manual')).toBeInTheDocument();
  });

  it('shows the raw provider description suffix when it differs from the payee', () => {
    renderRow(
      <PendingUpdateRow
        row={makePending({
          payeeName: 'פוקס',
          provider: {
            date: '2026-05-20',
            amount: -88,
            description: 'פוקס באר שבע',
            type: 'normal',
          },
        })}
        {...PROPS}
      />
    );
    expect(screen.getByText(/פוקס באר שבע/)).toBeInTheDocument();
  });

  it('resyncs the memo input when row.memo changes underneath it (Undo, propagation, refetch)', () => {
    const { rerender } = renderRow(
      <PendingUpdateRow row={makePending({ memo: 'a' })} {...PROPS} />
    );
    expect(screen.getByPlaceholderText('Add memo...')).toHaveValue('a');
    rerender(
      <TooltipProvider>
        <table>
          <tbody>
            <PendingUpdateRow row={makePending({ memo: 'b' })} {...PROPS} />
          </tbody>
        </table>
      </TooltipProvider>
    );
    expect(screen.getByPlaceholderText('Add memo...')).toHaveValue('b');
  });

  describe('bank-truth correction and memo hint', () => {
    it('shows the YNAB date and amount the import will replace', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            ynabTransaction: {
              ...makePending().ynabTransaction,
              amount: -85000,
              cleared: 'uncleared', // a real pending row
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.getByText('was 05-19')).toBeInTheDocument();
      expect(screen.getByText('was −₪85.00')).toBeInTheDocument();
    });

    it('shows no correction on a categoryLocked row (its date/amount are never written)', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            categoryLocked: true,
            ynabTransaction: { ...makePending().ynabTransaction, amount: -85000 },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(/^was /)).toBeNull();
    });

    it('shows no correction on a row YNAB already has cleared (its date/amount are never written)', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            ynabTransaction: {
              ...makePending().ynabTransaction,
              amount: -85000,
              cleared: 'cleared',
            },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(/^was /)).toBeNull();
    });

    it('shows no correction on a categoryLocked TRANSFER row either', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            categoryLocked: true,
            transferPayeeId: 'tp-1',
            transferAccountId: 'acct-1',
            transferAccountName: 'Max',
            ynabTransaction: { ...makePending().ynabTransaction, amount: -85000 },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(/^was /)).toBeNull();
    });

    it('shows no correction when YNAB already agrees with the bank', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            ynabTransaction: { ...makePending().ynabTransaction, date: '2026-05-20' },
          })}
          {...PROPS}
        />
      );
      expect(screen.queryByText(/^was /)).toBeNull();
    });

    it('offers the bank memo beside a YNAB-seeded memo and writes it on "use"', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            memo: 'my note',
            bankMemo: 'bank text',
            ynabTransaction: { ...makePending().ynabTransaction, memo: 'my note' },
          })}
          {...PROPS}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Use bank memo' }));
      expect(mocks.store.updateTransaction).toHaveBeenCalledWith('s1', 'p1', {
        memo: 'bank text',
      });
    });
  });

  describe('gid seam', () => {
    it('uses the bare rowId for data-row-id, selection, and actions when gid is omitted', () => {
      const { container } = renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
      expect(container.querySelector('tbody > tr')).toHaveAttribute('data-row-id', 'p1');
      fireEvent.click(screen.getByRole('checkbox'));
      expect(mocks.store.toggleRowSelection).toHaveBeenCalledWith('p1');
    });

    it('uses the composite gid for data-row-id, selection, and actions when provided', () => {
      const onToggleApprove = vi.fn();
      mocks.store.selectedRows = new Set<string>(['s1::p1']);
      const { container } = renderRow(
        // Needs a category so Approve is enabled — this test is about the gid wiring,
        // not approvability, which has its own dedicated tests above.
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1' })}
          {...PROPS}
          gid="s1::p1"
          onToggleApprove={onToggleApprove}
        />
      );
      expect(container.querySelector('tbody > tr')).toHaveAttribute('data-row-id', 's1::p1');
      expect(screen.getByRole('checkbox')).toBeChecked();
      fireEvent.click(screen.getByRole('checkbox'));
      expect(mocks.store.toggleRowSelection).toHaveBeenCalledWith('s1::p1');
      fireEvent.click(screen.getByLabelText('Approve'));
      expect(onToggleApprove).toHaveBeenCalledWith('s1::p1');
    });
  });

  // Parity with the new-transaction row: a pending update must be fully editable.
  describe('editable category + payee (pending parity)', () => {
    it('renders an inline CategoryPicker — clicking the category opens the category search', async () => {
      renderRow(<PendingUpdateRow row={makePending()} {...PROPS_DATA} />);
      fireEvent.click(screen.getByText('Clothing'));
      expect(await screen.findByPlaceholderText('Search categories...')).toBeInTheDocument();
    });

    it('spreads a picked category: onCategoryPicked runs once the pick is saved', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      const onCategoryPicked = vi.fn();
      renderRow(
        <PendingUpdateRow
          row={makePending()}
          {...PROPS_DATA}
          gid="s1::p1"
          onCategoryPicked={onCategoryPicked}
        />
      );
      fireEvent.click(screen.getByText('Clothing'));
      const options = await screen.findAllByRole('option');
      fireEvent.click(itemAt(options, 0));
      await vi.waitFor(() => expect(onCategoryPicked).toHaveBeenCalledWith('s1', 'p1'));
    });

    it('does not spread a pick the server refused (the row is back on its old category)', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(false);
      const onCategoryPicked = vi.fn();
      renderRow(
        <PendingUpdateRow
          row={makePending()}
          {...PROPS_DATA}
          gid="s1::p1"
          onCategoryPicked={onCategoryPicked}
        />
      );
      fireEvent.click(screen.getByText('Clothing'));
      const options = await screen.findAllByRole('option');
      fireEvent.click(itemAt(options, 0));
      await vi.waitFor(() => expect(mocks.store.updateTransaction).toHaveBeenCalled());
      await Promise.resolve();
      expect(onCategoryPicked).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('offers "Always categorise" after a saved category pick on an uncategorized row', async () => {
      mocks.toast.mockClear();
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: null, categoryName: null, categorySuggestion: null })}
          {...PROPS_DATA}
          gid="s1::p1"
        />
      );
      fireEvent.click(screen.getByText('Select category...'));
      const options = await screen.findAllByRole('option');
      fireEvent.click(itemAt(options, 0));
      await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1));
      const [message, opts] = mocks.toast.mock.calls[0] as [
        string,
        { action?: { label?: string } },
      ];
      expect(message).toMatch(/^Always categorise פוקס as /);
      expect(opts.action?.label).toBe('Always');
    });

    it('does not offer when changing a category suggested by YNAB history', async () => {
      mocks.toast.mockClear();
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      renderRow(
        <PendingUpdateRow
          row={makePending({
            categorySuggestion: {
              categoryId: 'c-old',
              categoryName: 'Clothing',
              source: 'payee_history',
              confidence: 'high',
              reason: 'Previously used',
            },
          })}
          {...PROPS_DATA}
          gid="s1::p1"
        />
      );
      fireEvent.click(screen.getByText('Clothing'));
      const options = await screen.findAllByRole('option');
      fireEvent.click(itemAt(options, 0));
      await vi.waitFor(() => expect(mocks.store.updateTransaction).toHaveBeenCalled());
      await Promise.resolve();
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('renders an inline PayeeAutocomplete — clicking the payee opens the payee search', async () => {
      renderRow(<PendingUpdateRow row={makePending()} {...PROPS_DATA} />);
      fireEvent.click(screen.getByText('פוקס'));
      expect(await screen.findByPlaceholderText('Search payees...')).toBeInTheDocument();
    });

    it('falls back to a static category label when no categories are provided', () => {
      renderRow(<PendingUpdateRow row={makePending()} {...PROPS} />);
      fireEvent.click(screen.getByText('Clothing'));
      expect(screen.queryByPlaceholderText('Search categories...')).not.toBeInTheDocument();
    });
  });

  // A pending row marked as a transfer gets the same locked "Transfer · N/A" category pill.
  describe('transfer rows', () => {
    it('shows the locked "Transfer · N/A" pill instead of the category picker', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            payeeName: 'Transfer : Checking - One Zero',
            transferPayeeId: 'tp-oz',
            transferAccountId: 'acct-oz',
            transferAccountName: 'Checking - One Zero',
            categoryId: null,
            categoryName: null,
          })}
          {...PROPS_DATA}
        />
      );
      expect(screen.getByText('Transfer · N/A')).toBeInTheDocument();
      expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
    });
  });

  // Existing-YNAB-split rows (read-only) + the pending split-editor seam.
  describe('splits', () => {
    const twoSubs: YnabSubTransaction[] = [
      subTx({ id: 'sub-1', amount: -150000, category_name: 'Internet' }),
      subTx({ id: 'sub-2', amount: -41330, category_name: 'Phone' }),
    ];

    const balancedLines: SplitLine[] = [
      splitLine({ lineId: 'sl-1', amount: -50000 }),
      splitLine({ lineId: 'sl-2', amount: -38000 }),
    ];

    describe('existing YNAB split (read-only)', () => {
      function existingSplitRow(overrides: Partial<SyncSessionPendingUpdate> = {}) {
        return makePending({
          ynabTransaction: {
            id: 'y1',
            date: '2026-05-19',
            amount: -191330,
            payee_name: 'Bezeq',
            memo: null,
            import_id: null,
            subtransactions: twoSubs,
          },
          provider: { date: '2026-05-20', amount: -187.36, description: 'בזק', type: 'normal' },
          categoryId: null,
          categoryName: null,
          categorySuggestion: null,
          // Production sets this via `isLockedSplit` at session-creation time for exactly
          // this shape (an existing YNAB split) — see session-writer.ts. Without it the row
          // would fail the new Approve gate (it has no categoryId), which isn't the point of
          // this fixture.
          categoryLocked: true,
          ...overrides,
        });
      }

      it('shows a locked, readonly Split pill and NO category picker', () => {
        renderRow(<PendingUpdateRow row={existingSplitRow()} {...PROPS_DATA} />);
        const pill = screen.getByText(/Split · 2 lines/);
        expect(pill).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByRole('button', { name: /Split/ })).not.toBeInTheDocument();
        expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
      });

      it('lists each sub-line in the expanded detail row', () => {
        renderRow(<PendingUpdateRow row={existingSplitRow()} {...PROPS_DATA} />);
        fireEvent.click(screen.getByText('update'));
        expect(screen.getByText('Internet')).toBeInTheDocument();
        expect(screen.getByText('Phone')).toBeInTheDocument();
      });

      it('shows the amount-mismatch banner when the bank amount differs from the YNAB split total', () => {
        renderRow(<PendingUpdateRow row={existingSplitRow()} {...PROPS_DATA} />);
        fireEvent.click(screen.getByText('update'));
        expect(
          screen.getByText(/YNAB ignores amount changes on split transactions/)
        ).toBeInTheDocument();
      });

      it('shows NO mismatch banner when the bank amount agrees with the YNAB split total', () => {
        renderRow(
          <PendingUpdateRow
            row={existingSplitRow({
              provider: { date: '2026-05-20', amount: -191.33, description: 'בזק', type: 'normal' },
            })}
            {...PROPS_DATA}
          />
        );
        fireEvent.click(screen.getByText('update'));
        expect(
          screen.queryByText(/YNAB ignores amount changes on split transactions/)
        ).not.toBeInTheDocument();
      });

      it('keeps Approve enabled for a locked existing-split row', () => {
        renderRow(<PendingUpdateRow row={existingSplitRow()} {...PROPS_DATA} />);
        expect(screen.getByLabelText('Approve')).not.toBeDisabled();
      });

      it('only one sub-row is open at a time (detail vs split editor)', () => {
        const { container } = renderRow(
          <PendingUpdateRow
            row={existingSplitRow({ splitSuggestion: null })}
            {...PROPS_DATA}
            allowSplitConversion
          />
        );
        // Open the detail row first.
        fireEvent.click(screen.getByText('update'));
        expect(container.querySelectorAll('tbody > tr')).toHaveLength(2);
        expect(screen.getByText('Internet')).toBeInTheDocument();
        // Toggling it closed again leaves just the main row.
        fireEvent.click(screen.getByText('update'));
        expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
      });
    });

    describe('PENDING_SPLIT_CONVERSION_SUPPORTED gating', () => {
      it('does NOT offer the split editor when conversion is unsupported (default/false)', () => {
        renderRow(
          <PendingUpdateRow
            row={makePending({
              splitLines: balancedLines,
              categoryId: null,
              categoryName: null,
              categorySuggestion: null,
            })}
            {...PROPS_DATA}
            allowSplitConversion={false}
          />
        );
        expect(screen.queryByText(/Split ·/)).not.toBeInTheDocument();
      });

      it('offers the editable Split pill + editor when conversion is supported (true)', () => {
        const { container } = renderRow(
          <PendingUpdateRow
            row={makePending({
              splitLines: balancedLines,
              categoryId: null,
              categoryName: null,
              categorySuggestion: null,
            })}
            {...PROPS_DATA}
            allowSplitConversion
          />
        );
        const pill = screen.getByRole('button', { name: /Split · 2 lines/ });
        fireEvent.click(pill);
        const rows = container.querySelectorAll('tbody > tr');
        expect(rows).toHaveLength(2);
        expect(rows[1]?.querySelector('td')).toHaveAttribute('colspan', '9');
      });

      it('s cannot open the editor for a split suggestion when conversion is unsupported', () => {
        const { container } = renderRow(
          <PendingUpdateRow
            row={makePending({
              splitSuggestion: {
                lines: balancedLines,
                source: 'payee_split_history',
                confidence: 'high',
                reason: 'usually split',
                templateTotal: -88000,
              },
              categoryId: null,
              categoryName: null,
              categorySuggestion: null,
            })}
            {...PROPS_DATA}
            allowSplitConversion={false}
            editorRequest={{ key: 'p1', kind: 'split' }}
          />
        );
        expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
      });
    });
  });

  describe("an agent's proposal (review MCP server, DECISIONS #131)", () => {
    it('shows the Agent chip beside the payee and the memo while they are the agent’s', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            payeeName: 'Example Outlet',
            agentPayee: { value: 'Example Outlet', reason: 'Clothing chain' },
            memo: 'card 7101',
            agentMemo: { value: 'card 7101', reason: 'Card number' },
          })}
          {...PROPS_DATA}
        />
      );
      expect(screen.getAllByTestId('agent-proposal-chip')).toHaveLength(2);
    });

    it('drops the chips once a person changed the payee and the memo', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({
            payeeName: 'Changed',
            agentPayee: { value: 'Example Outlet', reason: 'Clothing chain' },
            memo: 'mine',
            agentMemo: { value: 'card 7101', reason: 'Card number' },
          })}
          {...PROPS_DATA}
        />
      );
      expect(screen.queryByTestId('agent-proposal-chip')).not.toBeInTheDocument();
    });
  });

  describe('read-only: no control the server would refuse', () => {
    const expectNoControls = () => {
      expect(screen.getByText('פוקס').closest('button')).toBeNull();
      expect(screen.getByText('Clothing').closest('button')).toBeNull();
      expect(screen.queryByPlaceholderText('Add memo...')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Approve')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Unapprove')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Ignore')).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox')).toBeDisabled();
    };

    it('a row of a finished review shows its fields as text and what became of it', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1', reviewStatus: 'skipped', memo: 'note' })}
          readOnly
          {...PROPS_DATA}
        />
      );
      expectNoControls();
      expect(screen.getByText('note')).toBeInTheDocument();
      expect(screen.getByText('Ignored')).toBeInTheDocument();
    });

    it('an imported row is read-only in an open review too', () => {
      renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1', reviewStatus: 'imported' })}
          {...PROPS_DATA}
        />
      );
      expectNoControls();
      expect(screen.getByText('Imported')).toBeInTheDocument();
    });

    it('keeps an open, pending row editable', () => {
      renderRow(<PendingUpdateRow row={makePending({ categoryId: 'c1' })} {...PROPS_DATA} />);
      expect(screen.getByPlaceholderText('Add memo...')).toBeInTheDocument();
      expect(screen.getByLabelText('Approve')).toBeInTheDocument();
    });

    it('shows original currency/amount and instalment position on a pending update row', () => {
      const base = makePending({ categoryId: 'c1', memo: 'YNAB note' });
      renderRow(
        <PendingUpdateRow
          row={{
            ...base,
            provider: {
              ...base.provider,
              amount: -146.8,
              originalAmount: -40,
              originalCurrency: 'USD',
              type: 'installments',
              installments: { number: 4, total: 12 },
            },
          }}
          {...PROPS_DATA}
        />
      );
      expect(screen.getByText('USD 40.00')).toBeInTheDocument();
      expect(screen.getByText('4 of 12')).toBeInTheDocument();
      expect(screen.getByDisplayValue('YNAB note')).toBeInTheDocument();
    });

    it('opens category, payee, transfer, and memo editors on editorRequest, and ignores them when read-only', async () => {
      const cat = renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1' })}
          editorRequest={{ key: 'p1', kind: 'category' }}
          {...PROPS_DATA}
        />
      );
      expect(await screen.findByPlaceholderText('Search categories...')).toHaveFocus();
      cat.unmount();

      const payee = renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1' })}
          editorRequest={{ key: 'p1', kind: 'payee' }}
          {...PROPS_DATA}
        />
      );
      expect(await screen.findByPlaceholderText('Search payees...')).toHaveFocus();
      payee.unmount();

      const xfer = renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1' })}
          editorRequest={{ key: 'p1', kind: 'transfer' }}
          {...PROPS_DATA}
        />
      );
      expect(await screen.findByPlaceholderText('Search accounts...')).toHaveFocus();
      xfer.unmount();

      const memo = renderRow(
        <PendingUpdateRow
          row={makePending({ categoryId: 'c1' })}
          editorRequest={{ key: 'p1', kind: 'memo' }}
          {...PROPS_DATA}
        />
      );
      expect(screen.getByPlaceholderText('Add memo...')).toHaveFocus();
      memo.unmount();

      for (const kind of ['category', 'payee', 'transfer', 'memo', 'split'] as const) {
        const ro = renderRow(
          <PendingUpdateRow
            row={makePending({ categoryId: 'c1', reviewStatus: 'imported' })}
            editorRequest={{ key: 'p1', kind }}
            {...PROPS_DATA}
          />
        );
        expect(ro.container.querySelectorAll('tbody > tr')).toHaveLength(1);
        expect(screen.queryByPlaceholderText('Search categories...')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('Search payees...')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('Search accounts...')).not.toBeInTheDocument();
        ro.unmount();
      }
    });

    it('suppresses the category-rule offer when payeeAutoResolved is false and payee differs from description', async () => {
      mocks.store.updateTransaction.mockResolvedValueOnce(true);
      renderRow(
        <PendingUpdateRow
          row={makePending({
            payeeName: 'Edited Payee',
            payeeAutoResolved: false,
            categoryId: null,
            categoryName: null,
            provider: {
              ...makePending().provider,
              description: 'RAW BANK DESC',
              amount: -50,
            },
          })}
          editorRequest={{ key: 'p1', kind: 'category' }}
          {...PROPS_DATA}
        />
      );

      await screen.findByPlaceholderText('Search categories...');
      const options = await screen.findAllByRole('option');
      fireEvent.click(itemAt(options, 0));

      await vi.waitFor(() => expect(mocks.store.updateTransaction).toHaveBeenCalledTimes(1));
      expect(mocks.toast).not.toHaveBeenCalled();
    });
  });
});
