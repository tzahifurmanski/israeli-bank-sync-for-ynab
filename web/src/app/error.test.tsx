// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
// The boundary Next wraps every route segment in, with `error.tsx` as its fallback: the test
// renders the app's error screen exactly where Next would, not a stand-in boundary.
import { ErrorBoundary } from 'next/dist/client/components/error-boundary';
import { __resetBrowserErrorsForTests } from '@/lib/browser-errors';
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

let fetchMock: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  shouldThrow = true;
  __resetBrowserErrorsForTests();
  // No server unless a test gives one: the report fails, and no reference is shown.
  fetchMock = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
  vi.stubGlobal('fetch', fetchMock);
  // React reports every error a boundary catches to console.error; the report is not the page.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
    expect(screen.getByText(/data\/logs\/events\.jsonl/)).toBeVisible();
    expect(document.body.innerHTML).not.toContain('sentinel-3f9a');
  });

  it('reports an error in the page without its message, and shows the reference the log has', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
    renderPage(<BrokenPage />);

    const reference = await screen.findByText(/^[0-9a-f]{8}$/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/client-errors');
    expect(JSON.parse(init?.body as string)).toEqual({
      kind: 'render',
      name: 'Error',
      page: '/',
      frames: [],
    });
    const sent = (init?.headers as Record<string, string>).traceparent;
    expect(sent?.slice(3, 11)).toBe(reference.textContent);
  });

  it('shows no reference when the server did not take the report', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 429 })));
    renderPage(<BrokenPage />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    // Every step from the answer to the screen: the report settles, then React renders.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByText(/Reference/)).toBeNull();
  });

  it('does not report an error the server already logged', () => {
    renderPage(<ThrowValue value={serverError('2786353142')} />);
    expect(fetchMock).not.toHaveBeenCalled();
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
