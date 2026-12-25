// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { PayeeAutocomplete } from './payee-autocomplete';
import type { AccountOption } from '@/stores/session-store';
import type { PayeeCategoryMapping } from '@sync/types';
import { itemAt } from '@sync/test-support';

const transferAccounts: AccountOption[] = [
  { id: 'acct-self', name: 'Checking - Poalim', transferPayeeId: 'tp-self' },
  { id: 'acct-oz', name: 'Checking - One Zero', transferPayeeId: 'tp-oz' },
  { id: 'acct-visa', name: 'VISA - 7103', transferPayeeId: 'tp-visa' },
];
const existingPayees = ['פוקס', 'נורית שפירא'];
const payeeCategoryMap: PayeeCategoryMapping[] = [];

afterEach(() => cleanup());

function renderPicker(value = 'פוקס') {
  const onUpdate = vi.fn();
  render(
    <PayeeAutocomplete
      sessionId="s1"
      rowId="new-1"
      value={value}
      originalValue="פוקס באר שבע"
      existingPayees={existingPayees}
      payeeCategoryMap={payeeCategoryMap}
      amount={-100}
      transferAccounts={transferAccounts}
      currentAccountId="acct-self"
      onUpdate={onUpdate}
    />
  );
  // Trigger shows the current value; clicking it opens the popover (search clears on open).
  fireEvent.click(screen.getByText(value));
  return onUpdate;
}

describe('PayeeAutocomplete — transfer accounts group', () => {
  it('lists transfer accounts under a Transfer header, excluding the current account', async () => {
    renderPicker();
    expect(await screen.findByText('Transfer to/from account')).toBeInTheDocument();
    expect(screen.getByText('Checking - One Zero')).toBeInTheDocument();
    expect(screen.getByText('VISA - 7103')).toBeInTheDocument();
    // No transfer-to-self: the row's own account is excluded.
    expect(screen.queryByText('Checking - Poalim')).not.toBeInTheDocument();
  });

  it('selecting an account → transfer update (transferPayeeId set, category + split cleared)', async () => {
    const onUpdate = renderPicker();
    fireEvent.click(await screen.findByText('Checking - One Zero'));
    expect(onUpdate).toHaveBeenCalledWith({
      payeeName: 'Transfer : Checking - One Zero',
      transferPayeeId: 'tp-oz',
      transferAccountId: 'acct-oz',
      transferAccountName: 'Checking - One Zero',
      categoryId: null,
      categoryName: null,
      splitLines: null,
    });
  });

  it('selecting a payee clears the transfer fields', async () => {
    const onUpdate = renderPicker();
    fireEvent.click(await screen.findByText('נורית שפירא'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        payeeName: 'נורית שפירא',
        transferPayeeId: null,
        transferAccountId: null,
        transferAccountName: null,
      })
    );
  });

  it('search filters accounts too (typing "zero" surfaces One Zero, hides VISA)', async () => {
    renderPicker();
    const input = await screen.findByPlaceholderText('Search payees...');
    fireEvent.change(input, { target: { value: 'zero' } });
    expect(screen.getByText('Checking - One Zero')).toBeInTheDocument();
    expect(screen.queryByText('VISA - 7103')).not.toBeInTheDocument();
  });

  it('renders no transfer group when no accounts are provided (backward compatible)', () => {
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        value="פוקס"
        originalValue="פוקס"
        existingPayees={existingPayees}
        payeeCategoryMap={payeeCategoryMap}
        amount={-100}
        onUpdate={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('פוקס'));
    expect(screen.queryByText('Transfer to/from account')).not.toBeInTheDocument();
  });

  it('regression — selecting a payee still clears the transfer (not just the split)', async () => {
    const onUpdate = renderPicker();
    fireEvent.click(await screen.findByText('נורית שפירא'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        transferPayeeId: null,
        transferAccountId: null,
        transferAccountName: null,
      })
    );
  });

  it('suppressCategoryHint: a payee-history category is not attached to a split row', async () => {
    const onUpdate = vi.fn();
    const mappingForPayee: PayeeCategoryMapping[] = [
      {
        payeeName: 'נורית שפירא',
        originalPayeeName: 'נורית שפירא',
        categoryId: 'c9',
        categoryName: 'Gifts',
        count: 1,
      },
    ];
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        amount={-100}
        value="פוקס"
        originalValue="פוקס באר שבע"
        existingPayees={existingPayees}
        payeeCategoryMap={mappingForPayee}
        suppressCategoryHint
        onUpdate={onUpdate}
      />
    );
    fireEvent.click(screen.getByText('פוקס'));
    fireEvent.click(await screen.findByText('נורית שפירא'));
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ payeeName: 'נורית שפירא' }));
    const call = onUpdate.mock.calls[0]?.[0];
    expect(call).not.toHaveProperty('categoryId');
    expect(call).not.toHaveProperty('categoryName');
  });

  it('without suppressCategoryHint, selecting a mapped payee still attaches its history category', async () => {
    const onUpdate = vi.fn();
    const mappingForPayee: PayeeCategoryMapping[] = [
      {
        payeeName: 'נורית שפירא',
        originalPayeeName: 'נורית שפירא',
        categoryId: 'c9',
        categoryName: 'Gifts',
        count: 1,
      },
    ];
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        amount={-100}
        value="פוקס"
        originalValue="פוקס באר שבע"
        existingPayees={existingPayees}
        payeeCategoryMap={mappingForPayee}
        onUpdate={onUpdate}
      />
    );
    fireEvent.click(screen.getByText('פוקס'));
    fireEvent.click(await screen.findByText('נורית שפירא'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: 'c9', categoryName: 'Gifts' })
    );
  });
});

describe('PayeeAutocomplete — the applied category follows the row amount', () => {
  const RTA = 'Inflow: Ready to Assign';
  // "bit": mostly income (Ready to Assign), but it pays out too.
  const bitMap: PayeeCategoryMapping[] = [
    {
      payeeName: 'bit',
      originalPayeeName: 'bit',
      categoryId: 'rta',
      categoryName: RTA,
      count: 26,
      outflow: { categoryId: 'var', categoryName: 'Variable Expenses', count: 4 },
      inflow: { categoryId: 'rta', categoryName: RTA, count: 26 },
    },
  ];

  function renderWithMap(amount: number, map = bitMap) {
    const onUpdate = vi.fn();
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        value="העברה"
        originalValue="העברה"
        existingPayees={['bit']}
        payeeCategoryMap={map}
        amount={amount}
        onUpdate={onUpdate}
      />
    );
    fireEvent.click(screen.getByText('העברה'));
    return onUpdate;
  }

  it("applies the payee's expense-side category on an outflow row", async () => {
    const onUpdate = renderWithMap(-120);
    fireEvent.click(await screen.findByText('bit'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: 'var', categoryName: 'Variable Expenses' })
    );
  });

  it('applies Ready to Assign on an inflow row', async () => {
    const onUpdate = renderWithMap(3000);
    fireEvent.click(await screen.findByText('bit'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: 'rta', categoryName: RTA })
    );
  });

  it('applies NO category on an outflow row when the payee has only income history', async () => {
    const inflowOnly: PayeeCategoryMapping[] = [{ ...itemAt(bitMap, 0), outflow: null }];
    const onUpdate = renderWithMap(-1873.64, inflowOnly);

    fireEvent.click(await screen.findByText('bit'));

    const update = itemAt(onUpdate.mock.calls, 0)[0];
    expect(update.payeeName).toBe('bit'); // the payee still applies
    expect(update).not.toHaveProperty('categoryId');
  });

  it('shows the direction-appropriate category as the hint', async () => {
    renderWithMap(-120);
    expect(await screen.findByText('Variable Expenses')).toBeInTheDocument();
    expect(screen.queryByText(RTA)).not.toBeInTheDocument();
  });
});

describe('PayeeAutocomplete — a payee is found in its history by its normalized name', () => {
  // The history map is keyed by `normalizePayeeName` (types.ts: "Normalized payee name"). The
  // picker used its own `toLowerCase()`, so a payee whose YNAB name differs from the key in
  // spacing, a company suffix or a Hebrew quote mark lost its usual category.
  const history = (payeeName: string, originalPayeeName: string): PayeeCategoryMapping[] => [
    {
      payeeName,
      originalPayeeName,
      categoryId: 'eat',
      categoryName: 'Eating Out',
      count: 4,
      outflow: { categoryId: 'eat', categoryName: 'Eating Out', count: 4 },
    },
  ];

  function renderWith(payees: string[], map: PayeeCategoryMapping[]) {
    const onUpdate = vi.fn();
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        value="CAFE ROMA TLV"
        originalValue="CAFE ROMA TLV"
        existingPayees={payees}
        payeeCategoryMap={map}
        amount={-48}
        onUpdate={onUpdate}
      />
    );
    fireEvent.click(screen.getByText('CAFE ROMA TLV'));
    return onUpdate;
  }

  it.each([
    ['extra spaces', 'Cafe  Roma', 'cafe roma', 'Cafe Roma'],
    ['a company suffix', 'Cafe Roma Ltd', 'cafe roma', 'Cafe Roma'],
    ['a Hebrew gershayim in בע״מ', 'קפה רומא בע״מ', 'קפה רומא', 'קפה רומא בע"מ'],
  ])(
    'with %s, the hint shows and picking the payee applies its category',
    async (_case, payee, key, original) => {
      const onUpdate = renderWith([payee], history(key, original));

      // Clicked through its hint: Testing Library would collapse the payee's double space.
      fireEvent.click(await screen.findByText('Eating Out'));
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ payeeName: payee, categoryId: 'eat', categoryName: 'Eating Out' })
      );
    }
  );

  it('still finds a payee by its original name, as written in the history', async () => {
    const onUpdate = renderWith(['Cafe Roma'], history('cafe roma', 'Cafe Roma'));
    fireEvent.click(await screen.findByText('Cafe Roma'));
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ categoryId: 'eat' }));
  });

  it('does not lend one payee another payee’s category', async () => {
    const onUpdate = renderWith(['Cafe Romano'], history('cafe roma', 'Cafe Roma'));
    fireEvent.click(await screen.findByText('Cafe Romano'));
    expect(itemAt(onUpdate.mock.calls, 0)[0]).not.toHaveProperty('categoryId');
  });
});

describe('PayeeAutocomplete — controlled open and transfer mode', () => {
  it('opens with search focused when open={true} and shows only transfer accounts in mode="transfer"', async () => {
    const onOpen = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <PayeeAutocomplete
        sessionId="s1"
        rowId="new-1"
        value="פוקס"
        originalValue="פוקס"
        existingPayees={existingPayees}
        payeeCategoryMap={payeeCategoryMap}
        amount={-100}
        transferAccounts={transferAccounts}
        currentAccountId="acct-self"
        open={true}
        mode="transfer"
        onOpen={onOpen}
        onOpenChange={onOpenChange}
        onUpdate={vi.fn()}
      />
    );
    const input = await screen.findByPlaceholderText('Search accounts...');
    expect(input).toHaveFocus();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Transfer to/from account')).toBeInTheDocument();
    expect(screen.queryByText('נורית שפירא')).not.toBeInTheDocument();
  });
});
