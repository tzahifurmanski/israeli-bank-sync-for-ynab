// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { CategoryCell } from './category-cell';
import { splitLine, subTx } from '@sync/test-support';
import type {
  SplitLine,
  SplitSuggestion,
  SyncSessionCategory,
  YnabSubTransaction,
} from '@sync/types';

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Everyday Expenses',
    categories: [
      { id: 'c1', name: 'Groceries', fullName: 'Everyday Expenses / Groceries' },
      { id: 'c2', name: 'Fuel', fullName: 'Everyday Expenses / Fuel' },
    ],
  },
];

// pinned: this file's historical defaults (amount/categoryId/categoryName differ from the
// shared builder's own default).
function makeLine(overrides: Partial<SplitLine> = {}): SplitLine {
  return splitLine({ amount: -100000, categoryId: 'c1', categoryName: 'Groceries', ...overrides });
}

// pinned: this file's historical defaults (amount/category_id/category_name differ from the
// shared builder's own default).
function makeSub(overrides: Partial<YnabSubTransaction> = {}): YnabSubTransaction {
  return subTx({ amount: -70000, category_id: 'c1', category_name: 'Groceries', ...overrides });
}

const twoSplitLines: SplitLine[] = [
  makeLine({ lineId: 'sl-1', amount: -70000 }),
  makeLine({ lineId: 'sl-2', amount: -30000, categoryId: 'c2', categoryName: 'Fuel' }),
];

function makeSuggestion(overrides: Partial<SplitSuggestion> = {}): SplitSuggestion {
  return {
    lines: twoSplitLines,
    source: 'payee_split_history',
    confidence: 'high',
    reason: 'Usually split this way',
    templateTotal: -100000,
    ...overrides,
  };
}

const BASE_PROPS = {
  sessionId: 's1',
  rowId: 'r1',
  rowKey: 'r1',
  categoryId: 'c1' as string | null,
  categoryName: 'Groceries' as string | null,
  categorySuggestion: null,
  categories,
  amount: -100000,
  isTransfer: false,
  splitEditorOpen: false,
  onOpenSplitEditor: vi.fn(),
  onRemoveSplit: vi.fn(),
  onUpdate: vi.fn(),
  fallback: <span>No category</span>,
};

afterEach(() => cleanup());

describe('CategoryCell', () => {
  it('renders the plain CategoryPicker for an ordinary row', () => {
    render(<CategoryCell {...BASE_PROPS} />);
    expect(screen.getByText('Groceries')).toBeInTheDocument();
    expect(screen.queryByText(/Split ·/)).not.toBeInTheDocument();
    expect(screen.queryByText('Transfer · N/A')).not.toBeInTheDocument();
  });

  it('renders a locked Transfer pill instead of the picker', () => {
    render(<CategoryCell {...BASE_PROPS} isTransfer categoryId={null} categoryName={null} />);
    expect(screen.getByText('Transfer · N/A')).toBeInTheDocument();
    expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
    expect(screen.queryByText('Groceries')).not.toBeInTheDocument();
  });

  it('renders an editable Split pill when the row carries splitLines', () => {
    render(<CategoryCell {...BASE_PROPS} splitLines={twoSplitLines} />);
    const btn = screen.getByRole('button', { name: /Split · 2 lines/ });
    expect(btn).toBeInTheDocument();
    expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
  });

  it('reflects splitEditorOpen via aria-expanded and calls onOpenSplitEditor on click', () => {
    const onOpenSplitEditor = vi.fn();
    render(
      <CategoryCell
        {...BASE_PROPS}
        splitLines={twoSplitLines}
        splitEditorOpen
        onOpenSplitEditor={onOpenSplitEditor}
      />
    );
    const btn = screen.getByRole('button', { name: /Split · 2 lines/ });
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(btn);
    expect(onOpenSplitEditor).toHaveBeenCalledTimes(1);
  });

  it('a transfer wins over splitLines when a row somehow carries both', () => {
    render(<CategoryCell {...BASE_PROPS} isTransfer splitLines={twoSplitLines} />);
    expect(screen.getByText('Transfer · N/A')).toBeInTheDocument();
    expect(screen.queryByText(/Split ·/)).not.toBeInTheDocument();
  });

  it('renders a readonly, locked Split pill (no picker at all) when existingSplitLines is non-empty', () => {
    render(
      <CategoryCell
        {...BASE_PROPS}
        categoryId={null}
        categoryName={null}
        existingSplitLines={[makeSub(), makeSub({ id: 'sub-2', category_id: 'c2' })]}
      />
    );
    const pill = screen.getByText(/Split · 2 lines/);
    expect(pill).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('button', { name: /Split/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Select category...')).not.toBeInTheDocument();
  });

  it('existingSplitLines wins over everything else (readonly beats transfer/splitLines)', () => {
    render(
      <CategoryCell
        {...BASE_PROPS}
        isTransfer
        splitLines={twoSplitLines}
        existingSplitLines={[makeSub()]}
      />
    );
    expect(screen.getByText(/Split · 1 lines/)).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByText('Transfer · N/A')).not.toBeInTheDocument();
  });

  it('shows an empty picker + a "Set up split" chip for a splitSuggestion row', () => {
    const onOpenSplitEditor = vi.fn();
    render(
      <CategoryCell
        {...BASE_PROPS}
        categoryId={null}
        categoryName={null}
        splitSuggestion={makeSuggestion()}
        onOpenSplitEditor={onOpenSplitEditor}
      />
    );
    expect(screen.getByText('Select category...')).toBeInTheDocument();
    const chip = screen.getByRole('button', { name: /Set up split/ });
    fireEvent.click(chip);
    expect(onOpenSplitEditor).toHaveBeenCalledTimes(1);
  });

  it('never offers an unassignable suggestion as a one-click item', async () => {
    render(
      <CategoryCell
        {...BASE_PROPS}
        categoryId={null}
        categoryName={null}
        categorySuggestion={{
          categoryId: 'cat-ghost-split-id',
          categoryName: 'Split',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Seen before',
        }}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));
    expect(await screen.findByPlaceholderText('Search categories...')).toBeInTheDocument();
    expect(screen.queryByText('Suggested')).not.toBeInTheDocument();
  });

  it('still offers an assignable suggestion as a one-click item', async () => {
    render(
      <CategoryCell
        {...BASE_PROPS}
        categoryId={null}
        categoryName={null}
        categorySuggestion={{
          categoryId: 'c2',
          categoryName: 'Fuel',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Seen before',
        }}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));
    expect(await screen.findByText('Suggested')).toBeInTheDocument();
  });

  it('picking a category clears BOTH the split and the transfer', async () => {
    const onUpdate = vi.fn();
    render(<CategoryCell {...BASE_PROPS} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText('Groceries'));
    fireEvent.click(await screen.findByText('Everyday Expenses / Fuel'));
    expect(onUpdate).toHaveBeenCalledWith({
      categoryId: 'c2',
      categoryName: 'Everyday Expenses / Fuel',
      splitLines: null,
      transferPayeeId: null,
      transferAccountId: null,
      transferAccountName: null,
    });
  });

  it('threads amount through to CategoryPicker so income-only categories are disabled on an outflow', async () => {
    const RTA = 'Inflow: Ready to Assign';
    const RTA_FULL = `Internal Master Category / ${RTA}`;
    const categoriesWithRta: SyncSessionCategory[] = [
      ...categories,
      {
        groupId: 'internal',
        groupName: 'Internal Master Category',
        categories: [{ id: 'rta', name: RTA, fullName: RTA_FULL }],
      },
    ];
    render(<CategoryCell {...BASE_PROPS} categories={categoriesWithRta} amount={-1873.64} />);
    fireEvent.click(screen.getByText('Groceries'));
    const item = (await screen.findByText(RTA_FULL)).closest('[data-slot="command-item"]');
    expect(item).toHaveAttribute('data-disabled', 'true');
    expect(screen.getByText('Income only')).toBeInTheDocument();
  });

  it('renders the fallback when no categories snapshot is available', () => {
    render(
      <CategoryCell {...BASE_PROPS} categories={undefined} fallback={<span>fallback-x</span>} />
    );
    expect(screen.getByText('fallback-x')).toBeInTheDocument();
  });
});
