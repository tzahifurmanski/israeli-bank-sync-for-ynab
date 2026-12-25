/**
 * Which error code a failed account gets (DECISIONS #180): the sync screen shows the code and its
 * entry's "what to do", and the server logs the same code on `job.account_failed`, so a code a
 * user quotes is found in the log. Read from the failure's type and the app's OWN message texts.
 * Pure; the screen and the server both import it.
 */

import type { ERROR_CODES, ErrorCode } from './error-codes.js';
import {
  BOT_CHECK_UNANSWERED_MESSAGE_START,
  CHROME_NOT_INSTALLED_MESSAGE,
  type SyncErrorType,
} from './sync-events.js';
import { ISRACARD_FAMILY } from './sync-windows.js';

/** The codes whose entry says what to do: only these can be an account's. */
export type AccountFailureCode = {
  [K in ErrorCode]: (typeof ERROR_CODES)[K] extends { todo: string } ? K : never;
}[ErrorCode];

export interface AccountFailure {
  type?: SyncErrorType | undefined;
  message: string;
  provider?: string | undefined;
}

/** The start of every message `YnabClient` words itself. */
const FROM_YNAB = /^YNAB API /;

/**
 * `auth` is also what a worker that stopped at setup says of every account, so a password is
 * named only when the message is about one.
 */
const ABOUT_A_PASSWORD = /^Sign-in failed|\bpassword\b/i;

export function accountFailureCode({
  type,
  message,
  provider,
}: AccountFailure): AccountFailureCode {
  // Before the type: a YNAB failure arrives as `auth`, `network`, `blocked` or `unknown`.
  if (FROM_YNAB.test(message)) return 'YNAB_CALL_FAILED';
  switch (type) {
    case 'auth':
      return ABOUT_A_PASSWORD.test(message) ? 'SIGN_IN_REFUSED' : 'JOB_ACCOUNT_FAILED';
    case 'blocked':
      if (message.startsWith(BOT_CHECK_UNANSWERED_MESSAGE_START)) return 'BOT_CHECK_UNANSWERED';
      return ISRACARD_FAMILY.has(provider ?? '') ? 'CARD_COMPANY_BLOCKED' : 'BANK_BLOCKED';
    case 'network':
      return 'BANK_UNREACHABLE';
    case 'tokenExpired':
      return 'ONEZERO_TOKEN_EXPIRED';
    case 'config':
      return message === CHROME_NOT_INSTALLED_MESSAGE ? 'CHROME_MISSING' : 'ACCOUNT_SETUP_NEEDED';
    case 'stale':
      return 'RETRY_OUT_OF_DATE';
    case 'requires2FA':
    case 'unknown':
    case undefined:
      return 'JOB_ACCOUNT_FAILED';
  }
}
