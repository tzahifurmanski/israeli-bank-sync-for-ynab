// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { CategoryPicker } from './category-picker';
import type { SyncSessionCategory } from '@sync/types';

const RTA = 'Inflow: Ready to Assign';
const RTA_FULL = `Internal Master Category / ${RTA}`;

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Everyday Expenses',
    categories: [
      { id: 'c1', name: 'Groceries', fullName: 'Everyday Expenses / Groceries' },
      { id: 'c2', name: 'Fuel', fullName: 'Everyday Expenses / Fuel' },
    ],
  },
  {
    groupId: 'internal',
    groupName: 'Internal Master Category',
    categories: [
      { id: 'rta', name: RTA, fullName: RTA_FULL },
      {
        id: 'uncat',
        name: 'Uncategorized',
        fullName: 'Internal Master Category / Uncategorized',
      },
    ],
  },
];

afterEach(() => cleanup());

async function openPicker(props: Partial<ComponentProps<typeof CategoryPicker>> = {}) {
  render(
    <CategoryPicker
      sessionId="s1"
      rowId="r1"
      value={null}
      valueName={null}
      categories={categories}
      amount={-100}
      suggestion={null}
      onUpdate={vi.fn()}
      {...props}
    />
  );
  fireEvent.click(screen.getByText('Select category...'));
  return screen.findByPlaceholderText('Search categories...');
}

describe('CategoryPicker — search matches the category name only (not the parent group)', () => {
  it('typing the parent group name does NOT match', async () => {
    const input = await openPicker();
    fireEvent.change(input, { target: { value: 'Everyday' } });
    expect(screen.queryByText('Everyday Expenses / Groceries')).not.toBeInTheDocument();
    expect(screen.getByText('No category found.')).toBeInTheDocument();
  });

  it('typing the category name DOES match', async () => {
    const input = await openPicker();
    fireEvent.change(input, { target: { value: 'Groc' } });
    expect(screen.getByText('Everyday Expenses / Groceries')).toBeInTheDocument();
    expect(screen.queryByText('Everyday Expenses / Fuel')).not.toBeInTheDocument();
  });
});

describe('CategoryPicker — the chosen name', () => {
  it('wraps a long name inside its cell instead of truncating or overflowing it', () => {
    const long =
      'Outside of Budget - Upcoming Expenses / Yearly Subscription - Service A Extended Family Package';
    render(
      <CategoryPicker
        sessionId="s1"
        rowId="r1"
        value="c1"
        valueName={long}
        categories={categories}
        amount={-100}
        suggestion={null}
        onUpdate={vi.fn()}
      />
    );
    const name = screen.getByText(long);
    const trigger = name.closest('button')!;
    for (const el of [name, trigger]) expect(el).not.toHaveClass('truncate');
    expect(name).toHaveClass('break-words');
    expect(trigger).toHaveClass('min-w-0');
  });
});

describe('CategoryPicker — income-only categories are gated by the row amount', () => {
  const itemFor = (fullName: string) =>
    screen.getByText(fullName).closest('[data-slot="command-item"]');

  it('shows Ready to Assign DISABLED with an "Income only" hint on an outflow row', async () => {
    await openPicker({ amount: -1873.64 });

    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'true');
    expect(screen.getByText('Income only')).toBeInTheDocument();
  });

  it('does not apply a disabled category when it is clicked', async () => {
    const onUpdate = vi.fn();
    await openPicker({ amount: -1873.64, onUpdate });

    fireEvent.click(screen.getByText(RTA_FULL));

    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('leaves Ready to Assign selectable on an inflow row', async () => {
    const onUpdate = vi.fn();
    await openPicker({ amount: 3000, onUpdate });

    expect(itemFor(RTA_FULL)).toHaveAttribute('data-disabled', 'false');
    expect(screen.queryByText('Income only')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(RTA_FULL));
    expect(onUpdate).toHaveBeenCalledWith({ categoryId: 'rta', categoryName: RTA_FULL });
  });

  it('leaves ordinary categories enabled on an outflow row', async () => {
    await openPicker({ amount: -100 });

    expect(itemFor('Everyday Expenses / Groceries')).toHaveAttribute('data-disabled', 'false');
  });

  it('never lists YNAB internals that cannot be assigned at all', async () => {
    await openPicker({ amount: 3000 });

    expect(screen.queryByText('Internal Master Category / Uncategorized')).not.toBeInTheDocument();
  });

  it("disables a legacy session's income-only SUGGESTION on an outflow row", async () => {
    const onUpdate = vi.fn();
    await openPicker({
      amount: -120,
      onUpdate,
      suggestion: {
        categoryId: 'rta',
        categoryName: RTA,
        source: 'payee_history',
        confidence: 'high',
        reason: 'Previously used 26 time(s) for "bit"',
      },
    });

    // The reason line is replaced by the explanation of why it can't be used.
    expect(screen.queryByText('Previously used 26 time(s) for "bit"')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(RTA));
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe('CategoryPicker — controlled open for keyboard shortcut', () => {
  it('opens with search focused when open={true} and closes via onOpenChange on selection', async () => {
    const onOpenChange = vi.fn();
    const onUpdate = vi.fn();
    render(
      <CategoryPicker
        sessionId="s1"
        rowId="r1"
        value={null}
        valueName={null}
        categories={categories}
        amount={-100}
        suggestion={null}
        open={true}
        onOpenChange={onOpenChange}
        onUpdate={onUpdate}
      />
    );
    const input = await screen.findByPlaceholderText('Search categories...');
    expect(input).toHaveFocus();
    fireEvent.click(screen.getByText('Everyday Expenses / Groceries'));
    expect(onUpdate).toHaveBeenCalledWith({
      categoryId: 'c1',
      categoryName: 'Everyday Expenses / Groceries',
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
