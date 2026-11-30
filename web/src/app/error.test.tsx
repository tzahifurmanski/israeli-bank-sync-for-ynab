// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
// The boundary Next wraps every route segment in, with `error.tsx` as its fallback: the test
// renders the app's error screen exactly where Next would, not a stand-in boundary.
import { ErrorBoundary } from 'next/dist/client/components/error-boundary';
import AppError from './error';

vi.mock('next/link', () => import('@/test-support/next-link-stub'));

/**
 * A thrown error can quote bank text, a payee or a file path. The screen shows fixed text and
 * Next's `digest` only, so this sentinel, which stands for all of those, must never reach the page.
 */
const SENTINEL = 'sentinel-3f9a payee SUPER-PHARM /Users/alex/israeli-bank-sync-for-ynab/data';

let shouldThrow = true;

/** A page component that fails while rendering, as a bug in a real page would. */
function BrokenPage(): React.ReactNode {
  if (shouldThrow) throw new Error(SENTINEL);
  return <p>The page rendered</p>;
}

/** What a Server Component error looks like on the client: Next's fixed text plus a digest. */
function serverError(digest: string): Error {
  return Object.assign(new Error(SENTINEL), { digest });
}

function ThrowValue({ value }: { value: unknown }): React.ReactNode {
  throw value;
}

function renderPage(page: React.ReactNode) {
  return render(
    <ErrorBoundary errorComponent={AppError}>
      <main>{page}</main>
    </ErrorBoundary>
  );
}

beforeEach(() => {
  shouldThrow = true;
  // React reports every error a boundary catches to console.error; the report is not the page.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('app/error.tsx — a render error inside a page', () => {
  it("shows the app's error screen with a way back to the dashboard and a retry", () => {
    renderPage(<BrokenPage />);

    expect(screen.getByRole('heading', { level: 1, name: 'Something went wrong' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('never shows the error message, its stack or any part of the thrown text', () => {
    renderPage(<BrokenPage />);

    // innerHTML, not textContent: an attribute (title, aria-label) must not carry it either.
    expect(document.body.innerHTML).not.toContain('sentinel-3f9a');
    expect(document.body.innerHTML).not.toContain('SUPER-PHARM');
    expect(document.body.innerHTML).not.toContain('/Users/alex');
    expect(document.body.innerHTML).not.toContain('at BrokenPage');
  });

  it('"Try again" renders the page again, and it shows once the cause is gone', () => {
    renderPage(<BrokenPage />);
    shouldThrow = false;

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(screen.getByText('The page rendered')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).toBeNull();
  });

  it("shows Next's digest as a reference, still without the message", () => {
    renderPage(<ThrowValue value={serverError('2786353142')} />);

    expect(screen.getByText('2786353142')).toBeVisible();
    expect(screen.getByText(/data\/logs\/ynab-sync\.log/)).toBeVisible();
    expect(document.body.innerHTML).not.toContain('sentinel-3f9a');
  });

  it.each([
    ['a digest with spaces (text, not a reference)', serverError('see payee SUPER PHARM')],
    ['an over-long digest', serverError('a'.repeat(65))],
    ['a digest that is not a string', Object.assign(new Error(SENTINEL), { digest: 42 })],
  ])('shows no reference for %s', (_name, value) => {
    renderPage(<ThrowValue value={value} />);

    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
    expect(screen.queryByText(/Reference/)).toBeNull();
    expect(document.body.innerHTML).not.toContain('SUPER PHARM');
  });

  it('handles a thrown value that is not an Error', () => {
    renderPage(<ThrowValue value={SENTINEL} />);

    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
    expect(document.body.innerHTML).not.toContain('sentinel-3f9a');
  });
});
