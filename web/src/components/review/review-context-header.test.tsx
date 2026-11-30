// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ReviewContextHeader } from './review-context-header';

afterEach(() => cleanup());

describe('ReviewContextHeader', () => {
  it('renders the "N transactions · M accounts" context line', () => {
    render(<ReviewContextHeader total={12} accounts={3} reviewed={4} onBack={vi.fn()} />);
    const heading = screen.getByRole('heading', { level: 1 });
    // The "·" sits in a margin-spaced span, so textContent has no spaces around it.
    expect(heading).toHaveTextContent('12 transactions');
    expect(heading).toHaveTextContent('3 accounts');
    expect(screen.getByText('4/12 reviewed')).toBeInTheDocument();
  });

  it('singularizes for one transaction / one account', () => {
    render(<ReviewContextHeader total={1} accounts={1} reviewed={0} onBack={vi.fn()} />);
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('1 transaction');
    expect(heading).toHaveTextContent('1 account');
    expect(heading).not.toHaveTextContent('transactions');
    expect(heading.querySelector('.mono-tile')).toBeNull(); // no `account` → old line, no tile
  });

  it('names the account (and drops the account count) when one account is in scope', () => {
    render(
      <ReviewContextHeader
        total={23}
        accounts={1}
        reviewed={4}
        account={{ accountName: 'VISA - 7103 (A)', provider: 'cal' }}
        onBack={vi.fn()}
      />
    );
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('VISA - 7103 (A)');
    expect(heading).toHaveTextContent('23 transactions');
    expect(heading).not.toHaveTextContent(/\baccounts?\b/);
    expect(heading).toHaveTextContent('CAL'); // the provider monogram tile
  });

  it('omits the provider tile when the account has no known provider', () => {
    render(
      <ReviewContextHeader
        total={1}
        accounts={1}
        reviewed={0}
        account={{ accountName: 'עו"ש', provider: null }}
        onBack={vi.fn()}
      />
    );
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('עו"ש');
    expect(heading).toHaveTextContent('1 transaction');
    expect(heading.querySelector('.mono-tile')).toBeNull();
  });

  it('does not divide by zero when there are no transactions', () => {
    render(<ReviewContextHeader total={0} accounts={0} reviewed={0} onBack={vi.fn()} />);
    expect(screen.getByText('0/0 reviewed')).toBeInTheDocument(); // no NaN%
  });

  it('calls onBack', () => {
    const onBack = vi.fn();
    render(<ReviewContextHeader total={5} accounts={2} reviewed={1} onBack={onBack} />);
    fireEvent.click(screen.getByLabelText('Back to dashboard'));
    expect(onBack).toHaveBeenCalled();
  });
});
