// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SplitLineRow } from './split-line-row';
import { splitLine, policyCategories, RTA_NAME } from '@sync/test-support';
import type { SplitLine, SyncSessionCategory } from '@sync/types';

afterEach(() => cleanup());

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Health',
    categories: [
      { id: 'c-med', name: 'Medical', fullName: '🩺 Medical' },
      { id: 'c-personal', name: 'Personal Care', fullName: '🪥 Personal Care' },
    ],
  },
];

// Every test below asserts on this exact default (the ₪300.00 medical line), so it's pinned
// here rather than left to the shared builder's own default.
function makeLine(overrides: Partial<SplitLine> = {}): SplitLine {
  return splitLine({
    amount: -300000,
    categoryId: 'c-med',
    categoryName: '🩺 Medical',
    ...overrides,
  });
}

describe('SplitLineRow', () => {
  it('renders the category name and the sign-adjusted (magnitude) amount', () => {
    render(
      <SplitLineRow
        line={makeLine()}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    expect(screen.getByText('🩺 Medical')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount for line 1')).toHaveValue('300.00');
  });

  it('reports amount changes in TRUE (parent-signed) milliunits', () => {
    const onAmountChange = vi.fn();
    render(
      <SplitLineRow
        line={makeLine()}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={onAmountChange}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText('Amount for line 1'), { target: { value: '200' } });
    expect(onAmountChange).toHaveBeenCalledWith('sl-1', -200000);
  });

  it('honors an explicit negative without re-applying the parent sign', () => {
    const onAmountChange = vi.fn();
    render(
      <SplitLineRow
        line={makeLine()}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={onAmountChange}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText('Amount for line 1'), { target: { value: '-50' } });
    expect(onAmountChange).toHaveBeenCalledWith('sl-1', 50000);
  });

  it('calls onCategoryChange when a new category is picked', async () => {
    const onCategoryChange = vi.fn();
    render(
      <SplitLineRow
        line={makeLine()}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={vi.fn()}
        onCategoryChange={onCategoryChange}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('🩺 Medical'));
    fireEvent.click(await screen.findByText('🪥 Personal Care'));
    expect(onCategoryChange).toHaveBeenCalledWith('sl-1', 'c-personal', '🪥 Personal Care');
  });

  it('labels the remove button for screen readers and calls onRemove with the lineId', () => {
    const onRemove = vi.fn();
    render(
      <SplitLineRow
        line={makeLine()}
        index={2}
        parentSign={-1}
        categories={categories}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={onRemove}
      />
    );
    const btn = screen.getByLabelText('Remove line 3');
    fireEvent.click(btn);
    expect(onRemove).toHaveBeenCalledWith('sl-1');
  });

  it('isolates the category cell for bidi (unicode-bidi: plaintext)', () => {
    const { container } = render(
      <SplitLineRow
        line={makeLine()}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    expect(container.querySelector('[style*="plaintext"]')).toBeTruthy();
  });

  it('renders the amount input dir="ltr" regardless of the category label', () => {
    render(
      <SplitLineRow
        line={makeLine({ categoryName: 'מכולת' })}
        index={0}
        parentSign={-1}
        categories={categories}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    expect(screen.getByLabelText('Amount for line 1')).toHaveAttribute('dir', 'ltr');
  });
});

describe('SplitLineRow — income-only category policy applies on EITHER sign', () => {
  const policyCats = policyCategories();
  // The picker's group items render `cat.fullName` (group-qualified), not the bare leaf name —
  // see `category-picker.tsx`'s `CommandItem` and the equivalent `RTA_FULL` fixture in
  // `category-picker.test.tsx`.
  const RTA_FULL = `Internal Master Category / ${RTA_NAME}`;
  const itemFor = (name: string) => screen.getByText(name).closest('[data-slot="command-item"]');

  it('disables Ready to Assign for a POSITIVE line inside a NEGATIVE (outflow) parent', async () => {
    render(
      <SplitLineRow
        line={splitLine({ amount: 10000, categoryId: null, categoryName: null })}
        index={0}
        parentSign={-1}
        categories={policyCats}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));

    expect(await screen.findByText(RTA_FULL)).toBeInTheDocument();
    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'true');
    expect(screen.getByText('Income only')).toBeInTheDocument();
  });

  it('disables Ready to Assign for a NEGATIVE line inside a POSITIVE (inflow) parent', async () => {
    render(
      <SplitLineRow
        line={splitLine({ amount: -10000, categoryId: null, categoryName: null })}
        index={0}
        parentSign={1}
        categories={policyCats}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));

    expect(await screen.findByText(RTA_FULL)).toBeInTheDocument();
    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'true');
    expect(screen.getByText('Income only')).toBeInTheDocument();
  });

  it('leaves Ready to Assign enabled for a POSITIVE line inside a POSITIVE (inflow) parent', async () => {
    render(
      <SplitLineRow
        line={splitLine({ amount: 10000, categoryId: null, categoryName: null })}
        index={0}
        parentSign={1}
        categories={policyCats}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));

    expect(await screen.findByText(RTA_FULL)).toBeInTheDocument();
    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'false');
    expect(screen.queryByText('Income only')).not.toBeInTheDocument();
  });

  // A ZERO-amount line has no sign of its own — `line.amount < 0` is false either way, so the
  // gate falls through entirely to the PARENT's sign.
  it('leaves Ready to Assign enabled for a ZERO-amount line inside a POSITIVE (inflow) parent', async () => {
    render(
      <SplitLineRow
        line={splitLine({ amount: 0, categoryId: null, categoryName: null })}
        index={0}
        parentSign={1}
        categories={policyCats}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));

    expect(await screen.findByText(RTA_FULL)).toBeInTheDocument();
    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'false');
    expect(screen.queryByText('Income only')).not.toBeInTheDocument();
  });

  it('disables Ready to Assign for a ZERO-amount line inside a NEGATIVE (outflow) parent', async () => {
    render(
      <SplitLineRow
        line={splitLine({ amount: 0, categoryId: null, categoryName: null })}
        index={0}
        parentSign={-1}
        categories={policyCats}
        onAmountChange={vi.fn()}
        onCategoryChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('Select category...'));

    expect(await screen.findByText(RTA_FULL)).toBeInTheDocument();
    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'true');
    expect(screen.getByText('Income only')).toBeInTheDocument();
  });
});
