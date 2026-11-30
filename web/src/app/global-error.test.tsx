// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import GlobalError from './global-error';

/** Stands for bank text or a path the thrown error might quote (see error.test.tsx). */
const SENTINEL = 'sentinel-81c2 payee SUPER-PHARM /Users/alex/israeli-bank-sync-for-ynab/data';
const thrown = Object.assign(new Error(SENTINEL), { digest: '1094475201' });

beforeEach(() => {
  // React 19 hoists <html>/<body> onto the document's own; it reports nesting under a test
  // container to console.error, which is not what this test is about.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('app/global-error.tsx — the root layout itself failed', () => {
  it('renders a whole document: its own <html lang="en"> and <body>', () => {
    const html = renderToStaticMarkup(
      <GlobalError error={thrown} reset={vi.fn()} retry={vi.fn()} />
    );

    expect(html).toMatch(/^<html lang="en">/);
    expect(html).toContain('<body');
    expect(html).toContain('<title>');
  });

  it('shows fixed text, a full-page link to the dashboard and the reference, never the message', () => {
    const html = renderToStaticMarkup(
      <GlobalError error={thrown} reset={vi.fn()} retry={vi.fn()} />
    );

    expect(html).toContain('Something went wrong');
    // A plain anchor: the layout that holds the client router is what failed, so the way back
    // is a full page load, never a client-side navigation.
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Back to dashboard<\/a>/);
    expect(html).toContain('1094475201');
    expect(html).not.toContain('sentinel-81c2');
    expect(html).not.toContain('SUPER-PHARM');
    expect(html).not.toContain('/Users/alex');
  });

  it('"Try again" calls Next\'s retry', () => {
    const retry = vi.fn();
    render(<GlobalError error={thrown} reset={vi.fn()} retry={retry} />);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(retry).toHaveBeenCalledTimes(1);
  });
});
