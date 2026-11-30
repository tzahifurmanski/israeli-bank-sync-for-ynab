// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import { ReviewNotices } from './review-notices';
import type { ReviewNotice } from '@sync/review-notices';

const LEDGER_FAILED: ReviewNotice = {
  kind: 'store',
  notice: { store: 'ledger', kind: 'capture-failed' },
};
const SET_ASIDE: ReviewNotice = {
  kind: 'store',
  notice: {
    store: 'ledger',
    kind: 'set-aside',
    keptPath: 'data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json',
  },
};

beforeEach(() => useJourneyStore.setState({ reviewNotices: [] }));
afterEach(() => cleanup());

describe('ReviewNotices (DECISIONS #134)', () => {
  it('renders nothing while there is nothing to say', () => {
    const { container } = render(<ReviewNotices />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows every notice under one heading, with the kept copy named as code', () => {
    useJourneyStore.getState().addReviewNotices([LEDGER_FAILED, SET_ASIDE]);
    render(<ReviewNotices />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Part of a review was not recorded');
    expect(alert).toHaveTextContent('could not be updated');
    expect(alert).toHaveTextContent('moved, unchanged, to');
    expect(
      screen.getByText('data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json')
        .tagName
    ).toBe('CODE');
  });

  it('stays until dismissed, and a later notice shows again', () => {
    useJourneyStore.getState().addReviewNotices([LEDGER_FAILED]);
    render(<ReviewNotices />);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss these notices' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => useJourneyStore.getState().addReviewNotices([SET_ASIDE]));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The app kept a copy of a file it records into'
    );
  });
});
