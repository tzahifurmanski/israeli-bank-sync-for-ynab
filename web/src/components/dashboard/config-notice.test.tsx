// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { ConfigFileReport } from '@sync/config-files';
import {
  ConfigFilesDisclosure,
  ConfigNotice,
  hasConfigNotice,
  noticeSignature,
} from './config-notice';

/**
 * The dashboard's view of the live config files (DECISIONS #122). The attention notice is for a
 * file that is invalid or has warnings, and names only those; a missing optional file is a
 * valid state (no rules, DECISIONS #92) and only shows in the quiet, collapsed disclosure.
 */

const ACCOUNTS_OK: ConfigFileReport = { file: 'config/accounts.json', status: 'ok' };
const missing = (name: string, advice: string): ConfigFileReport => ({
  file: `config/${name}.json`,
  status: 'missing',
  advice,
});
const RULES_MISSING = missing(
  'provider-rules',
  'No provider rules, so no row is classified as a transfer, a skip or a category by rule.'
);
const CATEGORY_MISSING = missing('category-rules', 'No category conventions.');
const ALIASES_MISSING = missing('payee-aliases', 'No learned payee renames yet.');
const CATEGORY_INVALID: ConfigFileReport = {
  file: 'config/category-rules.json',
  status: 'invalid',
  reason: 'has an invalid regex (Unterminated group) in rules[2]',
  advice: 'Edit config/category-rules.json to fix it.',
};
const ACCOUNTS_WARNED: ConfigFileReport = {
  file: 'config/accounts.json',
  status: 'ok',
  warnings: ['/mappings/0: unknown key "nickname"'],
};

/** A fresh checkout: accounts set up, none of the three optional files. */
const FRESH = [ACCOUNTS_OK, RULES_MISSING, CATEGORY_MISSING, ALIASES_MISSING];

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ConfigNotice — attention only for a real problem', () => {
  it('a fresh checkout (optional files missing) raises no notice at all', () => {
    const { container } = render(<ConfigNotice files={FRESH} />);

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(hasConfigNotice(FRESH)).toBe(false);
  });

  it('one invalid optional file: an alert naming that file only, with the reason and the fix', () => {
    render(
      <ConfigNotice files={[ACCOUNTS_OK, RULES_MISSING, CATEGORY_INVALID, ALIASES_MISSING]} />
    );

    const notice = screen.getByRole('alert', { name: 'A configuration file needs a fix' });
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Invalidconfig/category-rules.jsonThe file has an invalid regex (Unterminated group) in rules[2]. Edit config/category-rules.json to fix it.',
    ]);
    expect(notice).not.toHaveTextContent('provider-rules');
    expect(notice).not.toHaveTextContent('payee-aliases');
    expect(notice).not.toHaveTextContent('config/accounts.json');
  });

  it('a warning-only file: a status notice (not an alert) with what is passed over', () => {
    render(<ConfigNotice files={[ACCOUNTS_WARNED, RULES_MISSING]} />);

    const notice = screen.getByRole('status', {
      name: 'The app passes part of a configuration file over',
    });
    expect(notice).toHaveTextContent(
      'config/accounts.json Passed over: /mappings/0: unknown key "nickname".'
    );
    expect(notice).not.toHaveTextContent('provider-rules');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('dismissal is keyed on the set of problems: a missing file coming or going changes nothing, a new problem shows again', () => {
    const problem = [ACCOUNTS_OK, CATEGORY_INVALID];
    render(<ConfigNotice files={problem} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the configuration notice' }));

    expect(screen.queryByRole('alert')).toBeNull();
    expect(window.localStorage.getItem('ynab-sync.config-notice.dismissed')).toBe(
      noticeSignature(problem)
    );
    cleanup();

    // The same problem with a missing optional file beside it: still dismissed.
    render(<ConfigNotice files={[...problem, RULES_MISSING]} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(noticeSignature([...problem, RULES_MISSING])).toBe(noticeSignature(problem));
    cleanup();

    // A different problem: shown again.
    render(<ConfigNotice files={[ACCOUNTS_WARNED, CATEGORY_INVALID]} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('still shows, and still dismisses for the view, when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<ConfigNotice files={[ACCOUNTS_OK, CATEGORY_INVALID]} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the configuration notice' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ConfigFilesDisclosure — every file, quietly', () => {
  it('is collapsed by default, and opens to every file, missing ones as "Not present" with what that means', () => {
    render(<ConfigFilesDisclosure files={FRESH} />);

    const toggle = screen.getByRole('button', { name: 'Configuration files' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listitem')).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'OKconfig/accounts.json',
      `Not presentconfig/provider-rules.json${RULES_MISSING.advice}`,
      'Not presentconfig/category-rules.jsonNo category conventions.',
      'Not presentconfig/payee-aliases.jsonNo learned payee renames yet.',
    ]);
  });

  it('renders nothing without a report', () => {
    const { container } = render(<ConfigFilesDisclosure files={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
