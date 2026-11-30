// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { AccountFilterChips } from './account-filter-chips';
import type { AccountSummary } from '@sync/review-merge';
import { itemAt } from '@sync/test-support';

afterEach(() => cleanup());

const summaries: AccountSummary[] = [
  { ynabAccountId: 'acct-A', accountName: 'Visa A', provider: 'cal', count: 3 },
  { ynabAccountId: 'acct-B', accountName: 'Max B', provider: 'max', count: 1 },
];

describe('AccountFilterChips', () => {
  it('renders nothing for a single account (no point filtering one)', () => {
    const { container } = render(
      <AccountFilterChips
        summaries={[itemAt(summaries, 0)]}
        accountFilter={null}
        onSelect={vi.fn()}
      />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders an "All accounts" chip with the combined total plus one chip per account', () => {
    render(<AccountFilterChips summaries={summaries} accountFilter={null} onSelect={vi.fn()} />);
    expect(screen.getByText('All accounts')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument(); // 3 + 1 combined
    expect(screen.getByText('Visa A')).toBeInTheDocument();
    expect(screen.getByText('Max B')).toBeInTheDocument();
  });

  it('calls onSelect with the account id, and with null for "All accounts"', () => {
    const onSelect = vi.fn();
    render(<AccountFilterChips summaries={summaries} accountFilter="acct-A" onSelect={onSelect} />);
    fireEvent.click(screen.getByText('Max B'));
    expect(onSelect).toHaveBeenCalledWith('acct-B');
    fireEvent.click(screen.getByText('All accounts'));
    expect(onSelect).toHaveBeenCalledWith(null);
  });
});
