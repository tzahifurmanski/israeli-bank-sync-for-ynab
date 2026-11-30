// @vitest-environment jsdom
/** The footer: fixed text from `@sync/product`, and a safe external link to the source. */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  BANKS_NON_AFFILIATION,
  LICENCE_NOTICE,
  REPOSITORY_URL,
  YNAB_NON_AFFILIATION,
} from '@sync/product';
import { AppFooter } from './app-footer';

afterEach(cleanup);

describe('AppFooter', () => {
  it('says what the app is not, its licence and warranty', () => {
    render(<AppFooter />);
    const footer = screen.getByRole('contentinfo');
    expect(footer).toHaveTextContent(YNAB_NON_AFFILIATION);
    expect(footer).toHaveTextContent(BANKS_NON_AFFILIATION);
    expect(footer).toHaveTextContent(LICENCE_NOTICE);
    expect(footer).toHaveTextContent('AGPL-3.0-only');
    expect(footer).toHaveTextContent('no warranty');
  });

  it('links the source in a new tab without opener or referrer', () => {
    render(<AppFooter />);
    const link = screen.getByRole('link', { name: 'Source code' });
    expect(link).toHaveAttribute('href', REPOSITORY_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(' ').sort()).toEqual(['noopener', 'noreferrer']);
  });
});
