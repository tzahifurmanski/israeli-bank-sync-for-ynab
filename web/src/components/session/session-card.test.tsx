// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { SessionCard } from './session-card';

afterEach(() => cleanup());
import type { SessionSummary } from '@/stores/session-store';

// next/link wants the app-router context to render; stub it to a plain anchor
// so we can assert the href in isolation.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: '2026-05-30T10-00_oneZero_7108',
    createdAt: new Date().toISOString(),
    provider: 'oneZero',
    ynabAccountId: '00000000-0000-0000-0000-000000000000',
    ynabAccountName: 'חשבון עו"ש', // Hebrew (RTL)
    status: 'pending_review',
    stats: { totalFetched: 10, matched: 4, pendingMatches: 1, new: 3, skipped: 2 },
    ...overrides,
  };
}

describe('SessionCard', () => {
  it('renders the oneZero monogram tile (handoff mis-cased it as "onezero")', () => {
    render(<SessionCard session={makeSession()} />);
    const tile = screen.getByText('OZ');
    expect(tile).toHaveClass('mono-tile', 'pv-onezero');
    expect(tile).toHaveAttribute('aria-hidden', 'true');
  });

  it('renders the account name with dir="auto" for RTL', () => {
    render(<SessionCard session={makeSession()} />);
    expect(screen.getByText('חשבון עו"ש')).toHaveAttribute('dir', 'auto');
  });

  it('links to the session review page', () => {
    render(<SessionCard session={makeSession({ id: 'abc' })} />);
    expect(screen.getByRole('link')).toHaveAttribute('href', '/session/abc');
  });

  it('shows "{n} to review" (new + pendingMatches) when work remains', () => {
    render(
      <SessionCard
        session={makeSession({
          stats: { totalFetched: 5, matched: 0, pendingMatches: 1, new: 3, skipped: 1 },
        })}
      />
    );
    expect(screen.getByText('4 to review')).toBeInTheDocument();
  });

  it('shows "Ready to import" when nothing needs review', () => {
    render(
      <SessionCard
        session={makeSession({
          stats: { totalFetched: 5, matched: 5, pendingMatches: 0, new: 0, skipped: 0 },
        })}
      />
    );
    expect(screen.getByText('Ready to import')).toBeInTheDocument();
  });

  it('shows "Imported" for imported sessions', () => {
    render(<SessionCard session={makeSession({ status: 'imported' })} />);
    expect(screen.getByText('Imported')).toBeInTheDocument();
  });

  it('renders all four stat blocks', () => {
    render(<SessionCard session={makeSession()} />);
    for (const label of ['New', 'Matched', 'Pending', 'Skipped']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('never renders a blank tile for unknown providers', () => {
    render(<SessionCard session={makeSession({ provider: 'paypal' })} />);
    expect(screen.getByText('PA')).toHaveClass('mono-tile', 'pv-cal');
  });
});
