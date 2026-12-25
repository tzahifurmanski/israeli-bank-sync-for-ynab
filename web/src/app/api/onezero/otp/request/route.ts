import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';
import { otpFailureResponse } from '@/lib/onezero-otp-failure';
import { prepareOneZeroClientCert } from '@/lib/onezero-client-cert';
import { resolveOneZeroCredentialItem, ONEZERO_PHONE_FIELD } from '@/lib/onezero-credentials';
import { canRequestCode, createFlow, recordRequestAttempt } from '@/lib/onezero-otp-flows';
import type { OtpErrorResponse, OtpRequestResponse } from '@/lib/onezero-otp-api';
import { requestOneZeroOtp } from '@sync/onezero-otp';

// Talks to the OneZero identity API + the in-memory credential store — Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** E.164: leading + then 8–15 digits. Gates a CLIENT-supplied phone, and the stored one's hint. */
const PHONE_RE = /^\+\d{8,15}$/;

/** The last four digits of a phone number: enough to recognise it, too little to dial it. */
function lastFourDigits(phone: string): string {
  return phone.replace(/\D/g, '').slice(-4);
}

/**
 * POST /api/onezero/otp/request  { phone?: string }
 *
 * Triggers a OneZero OTP phone call (CALL_OTP — the only reliable channel: SMS
 * is often Twilio-blocked and EMAIL_OTP tokens don't work for login, so the
 * channel is deliberately not client-selectable) and returns `{ flowId }` for
 * the verify step. The identity-API `otpContext` stays server-side in the flow
 * store — it is NEVER included in the response.
 *
 * Phone resolution is STORE-FIRST and server-authoritative: the plan's rule is
 * that the OTP factor is never client-supplied. That rule is relaxed for
 * exactly one case — the credential bundle has no `phone` field yet (first-run
 * capture; the bundle schema predates this flow) — where a valid E.164 `phone`
 * from the body is accepted. Even then it is persisted only after a successful
 * verify proves the number actually received the code (see the verify route).
 * When the store HAS a phone, any client-supplied value is ignored outright
 * (the body isn't even read).
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/onezero/otp/request', async () => {
    const resolution = await resolveOneZeroCredentialItem();
    if (!resolution.ok) {
      return refusal(resolution.status, resolution.error);
    }

    const storePhone = resolution.fields[ONEZERO_PHONE_FIELD]?.trim();
    let phone: string;
    let phoneFromClient = false;
    if (storePhone) {
      phone = storePhone;
    } else {
      let body: Record<string, unknown>;
      try {
        body = await parseJsonObjectBody(request);
      } catch (error) {
        return errorResponse(error, 'OTP request failed unexpectedly');
      }
      const clientPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
      if (!clientPhone) {
        return refusal(
          400,
          'No phone number is stored for OneZero — provide the number that receives the verification call',
          { errorKind: 'missingPhone' } satisfies Omit<OtpErrorResponse, 'error'>
        );
      }
      if (!PHONE_RE.test(clientPhone)) {
        return refusal(400, 'phone must be in E.164 format: a leading + followed by 8–15 digits');
      }
      phone = clientPhone;
      phoneFromClient = true;
    }

    // The OneZero app's client certificate file (DECISIONS #119), BEFORE the throttle: a missing
    // or broken file places no call, so it must not cost the user the wait below.
    try {
      prepareOneZeroClientCert();
    } catch (error) {
      return otpFailureResponse(error, 'request', 'OTP request failed unexpectedly');
    }

    // Every identity request places a REAL phone call — enforce a minimum
    // interval since the last request ATTEMPT before calling the API. The
    // dialog surfaces a 429's message like any other request failure ("Try
    // again"), so no special client handling is needed.
    if (!canRequestCode()) {
      return refusal(429, 'Please wait before requesting another code.');
    }
    // Arm the throttle NOW — synchronously after the check, BEFORE the await
    // below — so overlapping requests can't both pass during the await window,
    // and a FAILED identity request is throttled too. The throttle protects the
    // identity API and the phone line, not just successes.
    recordRequestAttempt();

    try {
      const { otpContext } = await requestOneZeroOtp({ factorValue: phone });
      const flowId = createFlow({
        login: resolution.login,
        otpContext,
        phone,
        phoneFromClient,
      });
      return NextResponse.json({
        flowId,
        // Only for a stored value that is a real E.164 number: the stored field is never
        // validated (a hand-edited note), and a short value would come back whole.
        ...(phoneFromClient || !PHONE_RE.test(phone) ? {} : { phoneHint: lastFourDigits(phone) }),
      } satisfies OtpRequestResponse);
    } catch (error) {
      return otpFailureResponse(error, 'request', 'OTP request failed unexpectedly');
    }
  });
}
