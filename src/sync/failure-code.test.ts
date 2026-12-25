import { ERROR_CODES } from './error-codes.js';
import { accountFailureCode, type AccountFailure } from './failure-code.js';
import { CHROME_NOT_INSTALLED_MESSAGE, describeScraperError } from './sync-events.js';
import type { SyncErrorType } from './sync-events.js';

// A Record, so `npm run typecheck` fails here when a type is added.
const TYPES = Object.keys({
  requires2FA: 0,
  auth: 0,
  blocked: 0,
  network: 0,
  tokenExpired: 0,
  config: 0,
  stale: 0,
  unknown: 0,
} satisfies Record<SyncErrorType, 0>) as SyncErrorType[];

const scraped = (provider: string, errorType: string, raw: string): AccountFailure => ({
  provider,
  ...describeScraperError(provider, errorType, raw, 'Item'),
});

const PAGE = 'Failed to navigate to url https://bank.example/login, status code: 403';

describe('accountFailureCode', () => {
  it.each(TYPES)('%s has a code whose entry says what to do, in one line', (type) => {
    const code = accountFailureCode({ type, message: 'x', provider: 'max' });
    expect(ERROR_CODES[code].todo).toMatch(/^[^\n]{10,}$/);
  });

  it.each<[string, AccountFailure, string]>([
    ['a wrong password', scraped('max', 'invalidPassword', ''), 'SIGN_IN_REFUSED'],
    ['a password to change', scraped('max', 'changePassword', ''), 'SIGN_IN_REFUSED'],
    ['an Isracard block', scraped('isracard', 'generic', PAGE), 'CARD_COMPANY_BLOCKED'],
    ['an Amex block', scraped('amex', 'generic', 'Block Automation 429'), 'CARD_COMPANY_BLOCKED'],
    ["another bank's block", scraped('hapoalim', 'generic', 'HTTP 429'), 'BANK_BLOCKED'],
    [
      'an unanswered Cloudflare check',
      scraped('isracard', 'generic', `${PAGE} (Cloudflare challenge not completed within 9ms)`),
      'BOT_CHECK_UNANSWERED',
    ],
    [
      'a missing Chrome',
      { type: 'config', message: CHROME_NOT_INSTALLED_MESSAGE, provider: 'max' },
      'CHROME_MISSING',
    ],
    [
      'an expired OneZero token',
      scraped('oneZero', 'twoFactorRetrieverMissing', ''),
      'ONEZERO_TOKEN_EXPIRED',
    ],
    [
      'YNAB out of reach at setup, which is typed auth',
      { type: 'auth', message: 'YNAB API could not be reached: fetch failed' },
      'YNAB_CALL_FAILED',
    ],
    [
      'YNAB timing out',
      { type: 'network', message: 'YNAB API request timed out after 5ms' },
      'YNAB_CALL_FAILED',
    ],
    [
      'a YNAB refusal',
      { type: 'auth', message: "YNAB API error (401): [YNAB's text left out]" },
      'YNAB_CALL_FAILED',
    ],
    ['a bank out of reach', scraped('max', 'timeout', 'timed out'), 'BANK_UNREACHABLE'],
    ['another config problem', { type: 'config', message: 'Fix it.' }, 'ACCOUNT_SETUP_NEEDED'],
    [
      'an auth failure that is not about a password',
      { type: 'auth', message: 'the store cannot be read' },
      'JOB_ACCOUNT_FAILED',
    ],
    ['an out-of-date retry', { type: 'stale', message: 'x' }, 'RETRY_OUT_OF_DATE'],
    ['no type at all', { message: 'x' }, 'JOB_ACCOUNT_FAILED'],
  ])('names %s', (_name, failure, code) => {
    expect(accountFailureCode(failure)).toBe(code);
  });
});
