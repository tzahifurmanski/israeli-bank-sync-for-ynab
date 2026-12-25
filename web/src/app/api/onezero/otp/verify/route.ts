import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';
import { otpFailureResponse } from '@/lib/onezero-otp-failure';
import { prepareOneZeroClientCert } from '@/lib/onezero-client-cert';
import {
  resolveOneZeroCredentialItem,
  ONEZERO_PHONE_FIELD,
  ONEZERO_TOKEN_FIELD,
} from '@/lib/onezero-credentials';
import { getFlow, deleteFlow, recordFailedAttempt } from '@/lib/onezero-otp-flows';
import { updateBankField } from '@/lib/credentials';
import { sameLogin, unchangedLogin } from '@/lib/login-source';
import { markOneZeroTokenFresh } from '@/lib/onezero-token-freshness';
import { OTP_CODE_RE, type OtpErrorResponse, type OtpVerifyResponse } from '@/lib/onezero-otp-api';
import { ACCOUNTS_CONFIG_LOCK, sharedWriteLock } from '@/lib/write-lock';
import { getOneZeroIdToken, verifyOneZeroOtp, OneZeroOtpError } from '@sync/onezero-otp';
import { logEvent } from '@sync/log-file';

// Talks to the OneZero identity API + the in-memory credential store — Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/onezero/otp/verify  { flowId: string, otpCode: string }
 *
 * Completes the OTP flow started by `/api/onezero/otp/request`: verifies the
 * code against the parked `otpContext`, exchanges the single-use OTP token it
 * yields for OneZero's long-lived `idToken` (`/getIdToken`, DECISIONS #94), then
 * writes that token into the in-memory credential bundle via `updateBankField` (which also
 * attempts the 1Password write-back — on failure the credential gate's
 * dirty/"Retry save" machinery owns the retry, and `persisted: false` here just
 * lets the dialog mention it). A flow whose phone was client-supplied also gets
 * that phone persisted — only now, after the successful verify proved the
 * number received the code.
 *
 * Flow lifecycle: success deletes the flow; a rejected code (identity-API 4xx →
 * `errorKind: 'badCode'`) KEEPS it so the user can re-type; unknown/expired →
 * `errorKind: 'flowExpired'`. The token is NEVER included in any response.
 *
 * `reusable` says which token was saved: `true` for the `idToken` (every later sync logs
 * in with it, no phone call); `false` when the exchange failed or the item has no email or
 * password, in which case the OTP token is saved exactly as before #94, good for one sync.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/onezero/otp/verify', async () => {
    let body: Record<string, unknown>;
    try {
      body = await parseJsonObjectBody(request);
    } catch (error) {
      return errorResponse(error, 'OTP verification failed unexpectedly');
    }
    const flowId = typeof body.flowId === 'string' ? body.flowId : '';
    const otpCode = typeof body.otpCode === 'string' ? body.otpCode.trim() : '';
    if (!flowId || !OTP_CODE_RE.test(otpCode)) {
      return refusal(400, 'flowId (string) and otpCode (4–8 digits) are required');
    }

    const flow = getFlow(flowId);
    if (!flow) {
      return refusal(400, 'The code request expired — request a new code', {
        errorKind: 'flowExpired',
      } satisfies Omit<OtpErrorResponse, 'error'>);
    }

    // Resolve the credential item BEFORE verifying: if the store went not-ready
    // (or the item vanished), fail without consuming the one-shot code.
    const resolution = await resolveOneZeroCredentialItem();
    if (!resolution.ok) {
      return refusal(resolution.status, resolution.error);
    }
    if (!sameLogin(resolution.login, flow.login)) {
      deleteFlow(flowId);
      return refusal(
        400,
        'The OneZero login changed since the code was sent — request a new code',
        {
          errorKind: 'flowExpired',
        } satisfies Omit<OtpErrorResponse, 'error'>
      );
    }

    let otpToken: string;
    try {
      // The client certificate file (DECISIONS #119): a missing one sends nothing and keeps the flow.
      prepareOneZeroClientCert();
      ({ otpToken } = await verifyOneZeroOtp({ otpContext: flow.otpContext, otpCode }));
    } catch (error) {
      if (error instanceof OneZeroOtpError) {
        // Identity-API 4xx on verify = the code was wrong/not accepted. Keep the
        // flow so the user can simply re-type it — but COUNT the failure: at
        // MAX_VERIFY_ATTEMPTS the flow is deleted, so the next attempt reads
        // flowExpired ("Request a new code") instead of letting one otpContext
        // be brute-forced (or re-typed forever against a context the identity
        // API has already invalidated but keeps 4xx-ing).
        if (error.kind === 'http' && error.status !== undefined && error.status < 500) {
          recordFailedAttempt(flowId);
          const text = 'The code was not accepted — check it and try again';
          const answer = `The code was not accepted: POST ${error.path} failed: ${error.status}`;
          return errorResponse(
            new ApiError(
              400,
              text,
              { errorKind: 'badCode' } satisfies Omit<OtpErrorResponse, 'error'>,
              { logAs: answer }
            ),
            text
          );
        }
      }
      // Outage/shape drift (a fixed text per error kind) or anything unexpected (the generic
      // fallback, logged redacted); either way keep the flow so the user can retry.
      return otpFailureResponse(error, 'verify', 'OTP verification failed unexpectedly');
    }

    // The OTP token is single-use (DECISIONS #66); the idToken it buys is what the real app
    // keeps (upstream #1177/#1209). If the exchange fails, keep the OTP token: when the failure
    // came before OneZero spent it, it still logs in once, and asking for another code would
    // cost another phone call. The log line is value-free (path + status, redacted).
    const { email, password } = resolution.fields;
    let token = otpToken;
    let reusable = false;
    if (email && password) {
      try {
        ({ idToken: token } = await getOneZeroIdToken({ otpToken, email, password }));
        reusable = true;
      } catch (error) {
        logEvent('onezero.exchange_failed', {
          msg: '[onezero] could not exchange the code for the long-lived token; saving the one-sync token instead',
          code: 'ONEZERO_EXCHANGE_FAILED',
          error,
        });
      }
    }

    // In-memory update always sticks; `persisted` reports whether the 1Password
    // write-back made it too. Each write sends the WHOLE token item (DECISIONS #162,
    // never a login), so when a phone is captured too the LAST write's result is the
    // on-disk truth: a failed token write followed by a successful phone write
    // means everything (token included) made it after all.
    let persisted: boolean;
    try {
      // The token is kept by the login's name alone, so it is saved only while that name still
      // means the login the code was for. The lock keeps `POST /api/accounts` out until the save.
      persisted = await sharedWriteLock(ACCOUNTS_CONFIG_LOCK)(async () => {
        const login = await unchangedLogin(flow.login.itemName);
        if (login === null || !sameLogin(login, flow.login)) {
          throw new Error('the OneZero login changed during its sign-in; its token was not saved');
        }
        const saved = updateBankField(login.itemName, ONEZERO_TOKEN_FIELD, token);
        return flow.phoneFromClient
          ? updateBankField(login.itemName, ONEZERO_PHONE_FIELD, flow.phone).persisted
          : saved.persisted;
      });
    } catch (error) {
      // The credential store changed between the resolve above and this write
      // (flipped non-ready, the item vanished, or its login was pointed elsewhere). The one-shot code is SPENT
      // either way — the identity API already accepted it — so delete the flow;
      // re-verifying against a consumed context can't succeed. Fixed value-free
      // message: a thrown error's text could carry values, so only the redacted log keeps it.
      deleteFlow(flowId);
      const text = 'Credential store changed — reload credentials and run the refresh again.';
      return errorResponse(new ApiError(503, text, {}, { cause: error }), text);
    }

    // A single-use token has not logged in yet — the one sync it is good for may use it (see
    // `onezero-token-freshness.ts`); an idToken needs no mark, it is reusable by its type.
    // Memory is what the sync reads, so a still-pending 1Password save does not matter here.
    if (!reusable) markOneZeroTokenFresh(resolution.itemName);
    deleteFlow(flowId);
    logEvent('onezero.token_saved', {
      msg: '[onezero] the phone code was accepted',
      attrs: { reusable, persisted },
    });
    return NextResponse.json({ ok: true, persisted, reusable } satisfies OtpVerifyResponse);
  });
}
