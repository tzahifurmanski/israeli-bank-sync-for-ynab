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
