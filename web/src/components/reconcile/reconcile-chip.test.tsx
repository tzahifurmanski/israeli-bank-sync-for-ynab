// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ReconcileChip, reconcileChipFor } from './reconcile-chip';

vi.mock('next/link', () => import('@/test-support/next-link-stub'));

afterEach(cleanup);

describe('the reconciled chip', () => {
  it('reads Reconciled with the Israel date of reconciledAt', () => {
    render(
      <ReconcileChip
        state="reconciled"
        differenceMilli={0}
        reconciledAt="2026-12-12T10:00:00.000Z"
      />
    );
    expect(screen.getByText('Reconciled 12 Dec')).toBeInTheDocument();
  });

  it('reads the Israel day, not the UTC day, near midnight', () => {
    expect(reconcileChipFor('reconciled', 0, '2026-12-12T22:30:00.000Z').text).toBe(
      'Reconciled 13 Dec'
    );
  });

  it('reads plain Reconciled without a date, or with an unreadable one', () => {
    render(<ReconcileChip state="reconciled" differenceMilli={0} />);
    expect(screen.getByText('Reconciled')).toBeInTheDocument();
    expect(reconcileChipFor('reconciled', 0, 'soon').text).toBe('Reconciled');
    expect(reconcileChipFor('reconciled', 0, null).text).toBe('Reconciled');
  });

  it('is a positive chip', () => {
    expect(reconcileChipFor('reconciled', 0).tone).toBe('pos');
  });
});

describe('the waiting chip', () => {
  it('asks for the sync’s rows first, in the neutral colour, a card’s bill or not', () => {
    const waiting = { text: 'Import its rows first', tone: 'neutral' };
    expect(reconcileChipFor('waitingReview', null)).toEqual(waiting);
    expect(reconcileChipFor('waitingReview', null, null, '2026-12-12', 1)).toEqual(waiting);
  });
});

describe('the not compared chip', () => {
  it('says a sync’s balance was not compared yet, never that it was not checked', () => {
    expect(reconcileChipFor('notChecked', null, null, null, 0, true)).toEqual({
      text: 'Not compared yet',
      tone: 'neutral',
    });
    expect(reconcileChipFor('notChecked', null).text).toBe('Not checked');
  });
});

describe('the bill chip (decision 0163)', () => {
  it('names the bill a matching account was compared with', () => {
    expect(reconcileChipFor('matches', 0, null, '2026-12-12')).toEqual({
      text: 'Matches the 12 Dec bill',
      tone: 'pos',
    });
  });

  it('says the bill matches once its payment is cleared, only for a match', () => {
    expect(reconcileChipFor('matches', 0, null, '2026-12-12', 1)).toEqual({
      text: 'Matches the 12 Dec bill once its payment is cleared',
      tone: 'pos',
    });
    expect(reconcileChipFor('matches', 0, null, '2026-12-12', 0).text).toBe(
      'Matches the 12 Dec bill'
    );
    expect(reconcileChipFor('mismatch', -5_000, null, '2026-12-12', 1).text).toBe(
      'Off by ₪5.00 from the 12 Dec bill'
    );
    expect(reconcileChipFor('reconciled', 0, null, '2026-12-12', 1).text).toBe(
      'Reconciled to the 12 Dec bill'
    );
    expect(reconcileChipFor('matches', 0, null, null, 1).text).toBe('Matches');
  });

  it('shows that copy on the chip', () => {
    render(
      <ReconcileChip
        state="matches"
        differenceMilli={0}
        billingDate="2026-12-12"
        paymentsToClear={2}
      />
    );
    expect(
      screen.getByText('Matches the 12 Dec bill once its payment is cleared')
    ).toBeInTheDocument();
  });

  it('names the bill and the amount an account is off by, the amount in dir="ltr"', () => {
    expect(reconcileChipFor('mismatch', -412_360, null, '2026-12-12').text).toBe(
      'Off by ₪412.36 from the 12 Dec bill'
    );
    render(<ReconcileChip state="mismatch" differenceMilli={-412_360} billingDate="2026-12-12" />);
    expect(screen.getByText('Off by ₪412.36 from the 12 Dec bill')).toHaveAttribute('dir', 'ltr');
  });

  it('names the bill an account was reconciled to', () => {
    expect(reconcileChipFor('reconciled', 0, '2026-12-13T10:00:00.000Z', '2026-12-12').text).toBe(
      'Reconciled to the 12 Dec bill'
    );
  });

  it('keeps the plain words for a state with no bill, and for no billing date', () => {
    expect(reconcileChipFor('matches', 0, null, null).text).toBe('Matches');
    expect(reconcileChipFor('notChecked', null, null, '2026-12-12').text).toBe('Not checked');
    expect(reconcileChipFor('noBalance', null, null, '2026-12-12').text).toBe(
      'No balance from provider'
    );
  });
});
