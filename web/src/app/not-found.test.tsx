// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import NotFound from './not-found';

vi.mock('next/link', () => import('@/test-support/next-link-stub'));

afterEach(() => cleanup());

describe('app/not-found.tsx — an address with no page', () => {
  it("shows the app's own not-found screen with a way back to the dashboard", () => {
    render(<NotFound />);

    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    expect(screen.getByText('There is no page at this address.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute('href', '/');
    // Nothing on this screen can be retried: the address itself is wrong.
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
