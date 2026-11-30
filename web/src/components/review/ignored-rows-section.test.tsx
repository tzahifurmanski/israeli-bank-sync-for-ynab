// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { candidateRow, pendingRow, itemAt } from '@sync/test-support';
import { DUPLICATE_IMPORT_ID_NOTE } from '@sync/review-table-view';
import { IgnoredRowsSection, type IgnoredRowItem } from './ignored-rows-section';

afterEach(() => cleanup());

const items: IgnoredRowItem[] = [
  {
    sessionId: 's1',
    entry: {
      side: 'new',
      row: candidateRow({
        rowId: 'new-2',
        provider: {
          date: '2026-09-06',
          amount: 0,
          description: 'דמי כרטיס בנק הפועלים מסטר',
          type: 'installments',
        },
        payeeName: 'בנק הפועלים',
        reviewStatus: 'skipped',
      }),
    },
  },
  {
    sessionId: 's2',
    accountName: 'Max - 7101',
    entry: {
      side: 'pending',
      row: pendingRow({
        rowId: 'upd-1',
        provider: { date: '2026-09-10', amount: -42.5, description: 'Cafe', type: 'normal' },
        payeeName: 'Cafe',
        reviewStatus: 'skipped',
      }),
    },
  },
];

describe('IgnoredRowsSection', () => {
  it('renders nothing when no row is ignored', () => {
    const { container } = render(<IgnoredRowsSection items={[]} onRestore={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows each amount in a left-to-right element beside the Hebrew payee, as every amount is', () => {
    render(<IgnoredRowsSection items={items} onRestore={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));

    // The formatter's text is RTL-safe only inside an LTR isolate (DECISIONS #136).
    expect(screen.getByText('−₪42.50').closest('[dir="ltr"]')).not.toBeNull();
    expect(screen.getByText('₪0.00').closest('[dir="ltr"]')).not.toBeNull();
  });

  it('starts collapsed with a count, so ignored rows never crowd the review', () => {
    render(<IgnoredRowsSection items={items} onRestore={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Ignored \(2\)/ })).toBeInTheDocument();
    expect(screen.queryByText('בנק הפועלים')).not.toBeInTheDocument();
  });

  it('lists each ignored row when opened — date, amount, payee, bank text, account', () => {
    render(<IgnoredRowsSection items={items} onRestore={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));

    expect(screen.getByText('בנק הפועלים')).toBeInTheDocument();
    expect(screen.getByText('דמי כרטיס בנק הפועלים מסטר')).toBeInTheDocument();
    expect(screen.getByText('09-06')).toBeInTheDocument();
    expect(screen.getByText('−₪42.50')).toBeInTheDocument();
    expect(screen.getByText('Max - 7101')).toBeInTheDocument();
  });

  it('says why a row is there when YNAB refused its import id, and nothing for a user Ignore', () => {
    const withReason: IgnoredRowItem[] = [
      { ...itemAt(items, 0), entry: { ...itemAt(items, 0).entry, reason: 'duplicate_import_id' } },
      itemAt(items, 1),
    ];
    render(<IgnoredRowsSection items={withReason} onRestore={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));

    expect(screen.getAllByText(DUPLICATE_IMPORT_ID_NOTE)).toHaveLength(1);
    expect(screen.getByText(DUPLICATE_IMPORT_ID_NOTE).closest('li')).toHaveTextContent(
      'בנק הפועלים'
    );
  });

  it('Un-ignore restores that row in its own session', () => {
    const onRestore = vi.fn();
    render(<IgnoredRowsSection items={items} onRestore={onRestore} />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));

    fireEvent.click(screen.getByRole('button', { name: 'Un-ignore Cafe' }));

    expect(onRestore).toHaveBeenCalledWith('s2', 'upd-1');
  });

  it('in a finished review, says Un-ignore releases the ignore for the next sync', () => {
    const { unmount } = render(<IgnoredRowsSection items={items} onRestore={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));
    expect(screen.getByRole('button', { name: 'Un-ignore Cafe' })).toHaveAttribute(
      'title',
      'Put this row back into review'
    );
    unmount();

    render(<IgnoredRowsSection items={items} onRestore={vi.fn()} finished />);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(2\)/ }));
    expect(screen.getByRole('button', { name: 'Un-ignore Cafe' })).toHaveAttribute(
      'title',
      'Release the ignore: the next sync offers this row again'
    );
  });
});
