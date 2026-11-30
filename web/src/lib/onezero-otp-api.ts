/**
 * Typed wire contract for `POST /api/onezero/otp/*` — shared by the routes
 * (server) and `token-refresh-dialog.tsx` (client), the same way
 * `sync-events.ts` is the typed contract for the sync pipeline. This module
 * must stay free of server imports: the dialog is a client component, so
 * anything imported here reaches client bundles.
 */

/** Machine-readable error kinds the dialog branches on (free-text `error` is display-only). */
export type OneZeroOtpErrorKind = 'missingPhone' | 'flowExpired' | 'badCode';

/** Success body of `POST /api/onezero/otp/request` — the id for the verify step. */
export interface OtpRequestResponse {
  flowId: string;
  /**
   * The last four digits of the STORED number the call went to, so the dialog can say which
   * phone will ring. Never the whole number, and absent when the client just typed it.
   */
  phoneHint?: string;
}

/** Success body of `POST /api/onezero/otp/verify` — `persisted` reports whether
 *  the 1Password write-back made it too (false → the gate's "Retry save" owns it);
 *  `reusable` whether the saved token is the long-lived idToken (true: no more phone
 *  calls) or a single-use token good for one sync (DECISIONS #94). */
export interface OtpVerifyResponse {
  ok: true;
  persisted: boolean;
  reusable: boolean;
}

/** Non-2xx body of either route. `errorKind` only on the branchable cases. */
export interface OtpErrorResponse {
  error: string;
  errorKind?: OneZeroOtpErrorKind;
}

/** The verify route's code constraint: 4–8 digits. */
export const OTP_CODE_RE = /^\d{4,8}$/;
export const OTP_CODE_MIN_LENGTH = 4;
