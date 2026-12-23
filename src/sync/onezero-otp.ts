/**
 * OneZero identity-API OTP flow (device token → otp/prepare → otp/verify).
 *
 * Extracted from the one-time bootstrap script `scripts/onezero-get-token.ts`
 * so the SAME HTTP behavior is shared by both consumers: that CLI wrapper and
 * the web app's OTP-refresh API routes (which re-run this flow in-app when the
 * stored `otpLongTermToken` expires).
 *
 * Default channel is CALL_OTP — the reliable one: SMS is often Twilio-blocked
 * and EMAIL_OTP tokens don't work for `getIdToken`. The CALLER picks the
 * `factorValue` (phone for CALL_OTP/SMS_OTP, email for EMAIL_OTP) — this
 * module does not decide.
 *
 * No fs / process / child_process / `op` — the only I/O is HTTP via the
 * injectable `fetchImpl` seam, so the Jest runner (`npm run test:sync`) tests it
 * with a plain fake. The seam defaults to {@link ONEZERO_DEFAULT_FETCH}, the mTLS
 * adapter in `onezero-mtls-fetch.ts`. Every failure path throws {@link OneZeroOtpError}, whose message carries only the
 * URL path + HTTP status / missing-field name — NEVER the response body or
 * request values (the identity API's body could echo the factorValue/
 * otpContext, and routes surface these messages to the browser).
 */

import { oneZeroMtlsFetch } from './onezero-mtls-fetch.js';

export type OneZeroOtpChannel = 'CALL_OTP' | 'SMS_OTP' | 'EMAIL_OTP';

export const ONEZERO_IDENTITY_URL = 'https://identity.tfd-bank.com/v1';

/**
 * Failure classification for {@link OneZeroOtpError}:
 * - `http` — non-2xx response (`status` is set; routes use it to tell a
 *   verify-4xx "bad code, re-prompt" from a 5xx "identity API outage").
 * - `invalid-json` — a 2xx response whose body failed to parse as JSON
 *   (`status` is set).
 * - `shape` — valid JSON missing the expected `resultData.<field>`.
 */
export type OneZeroOtpErrorKind = 'http' | 'invalid-json' | 'shape';

/**
 * Typed error for every failure path in this module, so route consumers can
 * discriminate outcomes (`kind` + `status`) without parsing message strings.
 * Messages stay value-free (path + status / field name only) — see the module
 * doc comment.
 */
export class OneZeroOtpError extends Error {
  readonly path: string;
  readonly kind: OneZeroOtpErrorKind;
  /** HTTP status of the offending response; absent for `shape` failures. */
  readonly status?: number;

  constructor(
    message: string,
    details: { path: string; kind: OneZeroOtpErrorKind; status?: number }
  ) {
    super(message);
    this.name = 'OneZeroOtpError';
    this.path = details.path;
    this.kind = details.kind;
    // Conditional assignment (not `this.status = details.status`) so an
    // omitted status stays truly absent under exactOptionalPropertyTypes.
    if (details.status !== undefined) {
      this.status = details.status;
    }
  }
}

/**
 * Minimal structural slice of `fetch` — just what this module uses — so tests
 * (and future callers) can pass a plain fake without needing DOM lib types.
 * The global `fetch` satisfies it as-is. Note there is deliberately no
 * `text()`: the module is structurally incapable of reading a response body
 * into an error message.
 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The `fetchImpl` used when a caller passes none — see the module doc comment. */
export const ONEZERO_DEFAULT_FETCH: FetchLike = oneZeroMtlsFetch;

/**
 * POST a JSON body to `ONEZERO_IDENTITY_URL + path` and return the parsed
 * response. Non-ok → throws with the path + status only (no body text — see
 * the module doc comment).
 */
async function postJson(
  fetchImpl: FetchLike,
  path: string,
  body: Record<string, string>
): Promise<unknown> {
  const res = await fetchImpl(`${ONEZERO_IDENTITY_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new OneZeroOtpError(`POST ${path} failed: ${res.status}`, {
      path,
      kind: 'http',
      status: res.status,
    });
  }
  try {
    return await res.json();
  } catch {
    // Never rethrow the parse error: V8's SyntaxError message embeds a snippet
    // of the offending body (`Unexpected token 'o', "token=SECRE"...`), which
    // would violate the value-free-errors invariant.
    throw new OneZeroOtpError(`POST ${path} returned invalid JSON`, {
      path,
      kind: 'invalid-json',
      status: res.status,
    });
  }
}

/**
 * Value-free shape of one identity-API response, for `scripts/probe-onezero-login.ts`
 * (2026-09-30: does a login use up the long-term token, and does a response carry a
 * replacement?). Only KEY names, the HTTP status and a code-shaped `errorResponse.type`
 * survive — never a value, never the error message (which could echo a token).
 */
export interface OneZeroResponseShape {
  status: number;
  /** `resultData` present as an object. */
  ok: boolean;
  resultKeys: string[];
  errorType?: string;
  errorKeys?: string[];
}

const CODE_LIKE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** A code-shaped string (`ErrorInvalidToken`, `idToken`) — the only server text ever echoed. */
function codeLike(value: unknown): value is string {
  return typeof value === 'string' && CODE_LIKE.test(value);
}

const WITHHELD_TYPE = '<non-code type withheld>';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `resultData.<field>` when it is a non-empty string, else undefined (never throws). */
export function resultField(response: unknown, field: string): string | undefined {
  const value = asRecord(asRecord(response)?.['resultData'])?.[field];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Key names, each withheld unless code-shaped — a key is server data and could carry a value. */
function safeKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record)
    .map((key) => (codeLike(key) ? key : '<non-code key withheld>'))
    .sort();
}

export function describeOneZeroResponse(status: number, body: unknown): OneZeroResponseShape {
  const root = asRecord(body);
  const resultData = asRecord(root?.['resultData']);
  const shape: OneZeroResponseShape = {
    status,
    ok: resultData !== undefined,
    resultKeys: resultData ? safeKeys(resultData) : [],
  };
  const errorResponse = asRecord(root?.['errorResponse']);
  if (errorResponse) {
    const type = errorResponse['type'];
    shape.errorType = codeLike(type) ? type : WITHHELD_TYPE;
    shape.errorKeys = safeKeys(errorResponse);
  }
  return shape;
}

/**
 * Extract `resultData.<field>` from an ok response, throwing a clear,
 * value-free error naming the missing field when it is absent / not a
 * non-empty string (a shape drift in the identity API must fail loud, not
 * propagate `undefined` into the next request).
 */
function requireResultField(response: unknown, field: string, path: string): string {
  const value = resultField(response, field);
  if (value === undefined) {
    // The identity API answers a refusal with 200 + `errorResponse.type` (ErrorInvalidToken,
    // ErrorPassLocked, …). A code-shaped type says why without carrying a value.
    const type = asRecord(asRecord(response)?.['errorResponse'])?.['type'];
    const why = codeLike(type) ? ` (errorResponse.type ${type})` : '';
    throw new OneZeroOtpError(`POST ${path} response missing or empty resultData.${field}${why}`, {
      path,
      kind: 'shape',
    });
  }
  return value;
}

/** A JWT's payload claims, or undefined when `token` is not JWT-shaped. Never throws; never verifies. */
function jwtClaims(token: string | undefined): Record<string, unknown> | undefined {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    return asRecord(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    // silent-ok: a token with no claims to read is not the long-lived one, which is the answer.
    return undefined;
  }
}

/**
 * True when `token` is OneZero's long-lived `idToken`: a JWT whose payload says
 * `tokenType: 'idToken'`. Patch hunk 4's `login()` makes the same test (ported from upstream
 * #1209) and skips `/getIdToken` for such a token, so it is reusable. Anything else (the
 * single-use OTP token stored before DECISIONS #94) is spent by its first login.
 */
export function isOneZeroIdToken(token: string | undefined): boolean {
  return jwtClaims(token)?.['tokenType'] === 'idToken';
}

/**
 * When an `idToken` was issued (its `iat`, in seconds), or undefined for any other token or an
 * `idToken` without a numeric `iat`. Tells which of two saved `idToken`s is the newer one.
 */
export function oneZeroIdTokenIssuedAt(token: string | undefined): number | undefined {
  const claims = jwtClaims(token);
  if (claims?.['tokenType'] !== 'idToken') return undefined;
  const iat = claims['iat'];
  return typeof iat === 'number' ? iat : undefined;
}

/** Value-free shape of a stored OneZero token, for `scripts/probe-onezero-login.ts`. */
export interface OneZeroTokenShape {
  jwt: boolean;
  /** The `tokenType` claim when code-shaped. */
  tokenType?: string;
  /** Claim NAMES only, each withheld unless code-shaped. */
  claimKeys: string[];
  /** Whole days from `iat` to `exp`. */
  lifetimeDays?: number;
  /** Whole days from `nowMs` to `exp`. */
  expiresInDays?: number;
}

const DAY_SECONDS = 86_400;

export function describeOneZeroToken(token: string, nowMs: number = Date.now()): OneZeroTokenShape {
  const claims = jwtClaims(token);
  if (!claims) return { jwt: false, claimKeys: [] };
  const shape: OneZeroTokenShape = { jwt: true, claimKeys: safeKeys(claims) };
  const type = claims['tokenType'];
  if (type !== undefined) shape.tokenType = codeLike(type) ? type : WITHHELD_TYPE;
  const { iat, exp } = claims;
  if (typeof exp === 'number') {
    if (typeof iat === 'number') shape.lifetimeDays = Math.floor((exp - iat) / DAY_SECONDS);
    shape.expiresInDays = Math.floor((exp - nowMs / 1000) / DAY_SECONDS);
  }
  return shape;
}

/**
 * Request an OTP: obtain a device token (`/devices/token`), then trigger the
 * OTP send (`/otp/prepare`) to `factorValue` via `channel` (default CALL_OTP).
 * Returns the `otpContext` to pass to {@link verifyOneZeroOtp} together with
 * the code the user receives.
 */
export async function requestOneZeroOtp(opts: {
  factorValue: string;
  channel?: OneZeroOtpChannel;
  fetchImpl?: FetchLike;
}): Promise<{ otpContext: string }> {
  const fetchImpl = opts.fetchImpl ?? ONEZERO_DEFAULT_FETCH;
  const channel = opts.channel ?? 'CALL_OTP';

  const deviceResponse = await postJson(fetchImpl, '/devices/token', {
    extClientId: 'mobile',
    os: 'Android',
  });
  const deviceToken = requireResultField(deviceResponse, 'deviceToken', '/devices/token');

  const prepareResponse = await postJson(fetchImpl, '/otp/prepare', {
    factorValue: opts.factorValue,
    deviceToken,
    otpChannel: channel,
  });
  const otpContext = requireResultField(prepareResponse, 'otpContext', '/otp/prepare');

  return { otpContext };
}

/**
 * Verify the OTP code the user received (`/otp/verify`) and return the
 * long-term token (`otpLongTermToken`) that OneZero's scraper login uses.
 */
export async function verifyOneZeroOtp(opts: {
  otpContext: string;
  otpCode: string;
  fetchImpl?: FetchLike;
}): Promise<{ otpToken: string }> {
  const fetchImpl = opts.fetchImpl ?? ONEZERO_DEFAULT_FETCH;

  const verifyResponse = await postJson(fetchImpl, '/otp/verify', {
    otpContext: opts.otpContext,
    otpCode: opts.otpCode,
  });
  const otpToken = requireResultField(verifyResponse, 'otpToken', '/otp/verify');

  return { otpToken };
}

/**
 * Exchange a just-verified OTP token for OneZero's long-lived `idToken` (`/getIdToken`, the
 * first step of the library's own login, with the same body). The OTP token is single-use
 * (DECISIONS #66): this call spends it. The `idToken` is what the real app keeps and reuses
 * with `/sessions/token` (upstream #1177/#1209), and patch hunk 4's `login()` takes it in
 * place of an OTP token. A returned token that {@link isOneZeroIdToken} does not recognise
 * is refused, because the login would treat it as a spent OTP token.
 */
export async function getOneZeroIdToken(opts: {
  otpToken: string;
  email: string;
  password: string;
  fetchImpl?: FetchLike;
}): Promise<{ idToken: string }> {
  const fetchImpl = opts.fetchImpl ?? ONEZERO_DEFAULT_FETCH;

  const response = await postJson(fetchImpl, '/getIdToken', {
    otpSmsToken: opts.otpToken,
    email: opts.email,
    pass: opts.password,
    pinCode: '',
  });
  const idToken = requireResultField(response, 'idToken', '/getIdToken');
  if (!isOneZeroIdToken(idToken)) {
    throw new OneZeroOtpError(
      'POST /getIdToken returned a resultData.idToken that is not a OneZero idToken JWT',
      { path: '/getIdToken', kind: 'shape' }
    );
  }
  return { idToken };
}
