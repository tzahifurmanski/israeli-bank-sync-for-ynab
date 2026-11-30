// @vitest-environment jsdom
import { afterEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ExistingSplitPanel } from './existing-split-panel';
import { subTx as makeSub } from '@sync/test-support';
import type { YnabSubTransaction } from '@sync/types';

const twoSubs: YnabSubTransaction[] = [
  makeSub({ id: 'sub-1', amount: -150000, category_name: 'Internet' }),
  makeSub({ id: 'sub-2', amount: -41330, category_name: 'Phone', memo: 'line 2' }),
];

afterEach(() => cleanup());

describe('ExistingSplitPanel', () => {
  it('lists each sub-line with its category name and signed amount', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-191.33}
      />
    );
    expect(screen.getByText('Internet')).toBeInTheDocument();
    expect(screen.getByText('−₪150.00')).toBeInTheDocument();
    expect(screen.getByText('Phone')).toBeInTheDocument();
    expect(screen.getByText('−₪41.33')).toBeInTheDocument();
  });

  it('shows the memo alongside a sub-line that has one', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-191.33}
      />
    );
    expect(screen.getByText(/line 2/)).toBeInTheDocument();
  });

  it('renders a total line summing the sub-lines', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-191.33}
      />
    );
    expect(screen.getByText('Total')).toBeInTheDocument();
    expect(screen.getByText('−₪191.33')).toBeInTheDocument();
  });

  it('shows an informational mismatch banner when the bank amount differs from the YNAB split total', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-187.36}
      />
    );
    expect(
      screen.getByText(
        'YNAB ignores amount changes on split transactions — importing this update changes the payee and memo only.'
      )
    ).toBeInTheDocument();
  });

  it('shows NO banner when the bank amount matches the YNAB split total', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-191.33}
      />
    );
    expect(
      screen.queryByText(/YNAB ignores amount changes on split transactions/)
    ).not.toBeInTheDocument();
  });

  it('renders no "fix amount" control (there is nothing to fix — YNAB ignores it)', () => {
    render(
      <ExistingSplitPanel
        subtransactions={twoSubs}
        ynabAmountMilli={-191330}
        bankAmount={-187.36}
      />
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(/fix amount/i)).not.toBeInTheDocument();
  });

  it('shows an "Uncategorized" fallback for a sub-line with no category', () => {
    render(
      <ExistingSplitPanel
        subtransactions={[makeSub({ category_id: null, category_name: null })]}
        ynabAmountMilli={-150000}
        bankAmount={-150}
      />
    );
    expect(screen.getByText('Uncategorized')).toBeInTheDocument();
  });
});
