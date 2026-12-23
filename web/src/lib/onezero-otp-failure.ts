/**
 * The text a OneZero OTP route shows when the identity API fails. Selected by the error's
 * `kind` from a CLOSED set of our own strings — never the error's own message, which is built
 * from a request path and a status and could one day carry more. The status stays 502 (a
 * failure upstream). The one local failure, a client certificate file that cannot be used
 * (DECISIONS #119), gets our own text too, filled from the error's two typed fields (a short
 * phrase from the patch's closed set and the path it tried). Anything else is not here at all
 * and goes through `errorResponse` like every other route's unexpected failure.
 */
import type { NextResponse } from 'next/server';
import { OneZeroOtpError, type OneZeroOtpErrorKind } from '@sync/onezero-otp';
import {
  isOneZeroClientCertError,
  oneZeroClientPemModeWarning,
  type OneZeroClientCertError,
} from '@sync/onezero-client-pem';
import { ApiError, errorResponse } from './api-errors';

type OtpStep = 'request' | 'verify';

const OTP_FAILURE_MESSAGES: Record<OtpStep, Record<OneZeroOtpErrorKind, string>> = {
  request: {
    http: 'OneZero could not place the verification call — try again',
    // Unreachable for this step (`looksBlocked` takes it); kept so the table stays total.
    'invalid-json': 'OneZero returned an unexpected response — try again',
    shape: 'OneZero returned an unexpected response — try again',
  },
  verify: {
    http: 'OneZero could not verify the code right now — try again',
    'invalid-json': 'OneZero returned an unexpected response — try again',
    shape: 'OneZero returned an unexpected response — try again',
  },
};

/**
 * A request-step refusal that retrying will not clear (a Cloudflare bot wall answers 403 or
 * 429, or an HTML page where JSON was expected — `postJson` reports that as `invalid-json`)
 * and that costs a phone call per attempt. Decided from the error's typed fields only.
 */
const BLOCKED_REQUEST_MESSAGE =
  'OneZero refused the request and may be blocking automated access — wait a while before requesting another code. Each attempt places a phone call.';

function looksBlocked(error: OneZeroOtpError): boolean {
  if (error.kind === 'invalid-json') return true;
  return error.kind === 'http' && (error.status === 403 || error.status === 429);
}

/**
 * The setup text for a certificate file that cannot be used: what is wrong, where the file goes,
 * where the setup is described, and that nothing was sent (the loader runs before any request).
 */
function clientCertSetupMessage(error: OneZeroClientCertError): string {
  // A file open to other users says so too (DECISIONS #130): its mode, never its content.
  const openMode = oneZeroClientPemModeWarning(error.pemPath);
  return (
    `OneZero is not set up on this computer: its client certificate file cannot be used ` +
    `(${error.problem}). Put the OneZero app's client certificate and private key, as one PEM ` +
    `file, at ${error.pemPath}, then try again. See docs/reference/setup-and-integrations.md, ` +
    `"OneZero client certificate". Nothing was sent to OneZero.` +
    (openMode === undefined ? '' : ` ${openMode}`)
  );
}

/**
 * Render a failure from one of the two identity-API calls (or the certificate step before them).
 * The caught error stays as the cause, for the log alone: it names the path and the status.
 */
export function otpFailureResponse(error: unknown, step: OtpStep, fallback: string): NextResponse {
  if (isOneZeroClientCertError(error)) {
    return errorResponse(
      new ApiError(500, clientCertSetupMessage(error), {}, { cause: error }),
      fallback
    );
  }
  if (error instanceof OneZeroOtpError) {
    if (step === 'request' && looksBlocked(error)) {
      return errorResponse(
        new ApiError(502, BLOCKED_REQUEST_MESSAGE, {}, { cause: error }),
        fallback
      );
    }
    return errorResponse(
      new ApiError(502, OTP_FAILURE_MESSAGES[step][error.kind], {}, { cause: error }),
      fallback
    );
  }
  return errorResponse(error, fallback);
}
