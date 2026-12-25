/**
 * Server-side registry of pending OneZero OTP flows.
 *
 * `POST /api/onezero/otp/request` triggers the identity-API OTP call and parks
 * the returned `otpContext` here under a random `flowId`; the browser only ever
 * sees the flowId. `POST /api/onezero/otp/verify` looks the context back up to
 * complete the verification. The otpContext NEVER leaves this module except
 * into `verifyOneZeroOtp` — it must never be serialized into a response body.
 *
 * Lifecycle rules (enforced by the routes, enabled by this API shape):
 *  - SINGLE-PENDING policy: creating a new flow deletes any existing one, so
 *    at most one code is ever verifiable (and the map is bounded at one entry).
 *  - `getFlow` does NOT consume the entry — a rejected code (identity-API 4xx)
 *    keeps the flow alive so the user can simply re-type the code.
 *  - failed verifies are COUNTED (`recordFailedAttempt`); at
 *    {@link MAX_VERIFY_ATTEMPTS} the flow is deleted, so one otpContext can't
 *    be brute-forced — and a context the identity API has already invalidated
 *    (but keeps 4xx-ing) can't trap the user in a re-type-forever loop.
 *  - a successful verify calls `deleteFlow` explicitly.
 *  - entries expire after {@link FLOW_TTL_MS}; expired entries are pruned on
 *    every access (no timers) and an expired lookup returns `undefined`.
 *  - REQUEST THROTTLE: every OTP request places a REAL phone call, so the
 *    request route stamps the clock (`recordRequestAttempt`) as soon as
 *    `canRequestCode` passes — BEFORE awaiting the identity API, and therefore
 *    for FAILED requests too. The throttle protects the identity API and the
 *    phone line, not just successes: stamping only on success would let
 *    overlapping requests both pass during the await window, and let a failing
 *    request be retried in a tight unthrottled loop.
 *
 * globalThis-backed for the same reason as `sync-jobs.ts` / `credentials.ts`:
 * Next.js dev can load separate instances of this module per route segment
 * (`/api/onezero/otp/request` vs `.../verify`), so plain module-level state
 * would not be shared between them.
 */

import type { LoadedLogin } from './credentials';

/** How long a requested code stays verifiable. */
export const FLOW_TTL_MS = 5 * 60 * 1000;

/** Failed verify attempts after which the flow is deleted. */
export const MAX_VERIFY_ATTEMPTS = 5;

/** Minimum interval between OTP request ATTEMPTS (each one is a phone call). */
export const REQUEST_MIN_INTERVAL_MS = 30_000;

export interface OtpFlowEntry {
  /** The loaded login the sign-in is for, and where it was read from (DECISIONS #1082). */
  login: LoadedLogin;
  /** Identity-API context for this code — only ever handed to `verifyOneZeroOtp`. */
  otpContext: string;
  /** The phone the code was sent to (E.164). */
  phone: string;
  /**
   * True when the phone came from the request body (first-run capture) — the
   * verify route persists it to the credential bundle only after a successful
   * verify proves the number actually received the code.
   */
  phoneFromClient: boolean;
  /** Clock reading at creation (ms) — basis for TTL expiry. */
  createdAt: number;
  /** Failed verify attempts so far — the flow dies at {@link MAX_VERIFY_ATTEMPTS}. */
  attempts: number;
}

interface OtpFlowStoreState {
  flows: Map<string, OtpFlowEntry>;
  /** Clock reading of the last request ATTEMPT (`recordRequestAttempt`) — throttle basis. */
  lastRequestAt?: number;
}

const globalForFlows = globalThis as typeof globalThis & {
  __onezeroOtpFlows?: OtpFlowStoreState;
};

function getState(): OtpFlowStoreState {
  return (globalForFlows.__onezeroOtpFlows ??= { flows: new Map() });
}

/** Test-only: drop the globalThis singleton so each test starts empty. */
export function __resetOtpFlowsForTests(): void {
  delete globalForFlows.__onezeroOtpFlows;
}

/** Drop every entry older than the TTL. Called on every access — no timers. */
function pruneExpired(flows: Map<string, OtpFlowEntry>, nowMs: number): void {
  for (const [id, entry] of flows) {
    if (nowMs - entry.createdAt > FLOW_TTL_MS) flows.delete(id);
  }
}

/**
 * True when a new OTP request is allowed: no request attempt yet, or at
 * least {@link REQUEST_MIN_INTERVAL_MS} since the last one. `nowMs` is
 * injectable for tests. The request route checks this BEFORE calling the
 * identity API, so a throttled request never places a phone call.
 */
export function canRequestCode(nowMs: number = Date.now()): boolean {
  const { lastRequestAt } = getState();
  return lastRequestAt === undefined || nowMs - lastRequestAt >= REQUEST_MIN_INTERVAL_MS;
}

/**
 * Stamp the throttle clock for a request ATTEMPT. The request route calls this
 * the moment `canRequestCode` passes — synchronously, before awaiting the
 * identity API — so overlapping requests can't both pass during the await
 * window and a FAILED request arms the throttle too (see the module doc
 * comment: the throttle protects the identity API and the phone line, not just
 * successes). The single source of truth for `lastRequestAt` — `createFlow`
 * deliberately does not stamp it. `nowMs` is injectable for tests.
 */
export function recordRequestAttempt(nowMs: number = Date.now()): void {
  getState().lastRequestAt = nowMs;
}

/**
 * Park a freshly-requested OTP context and return its flowId (the only thing
 * the client is given). Deletes any existing flow (single-pending policy).
 * Does NOT touch the request throttle — `recordRequestAttempt` is the single
 * stamping point. `nowMs` is injectable for tests.
 */
export function createFlow(
  entry: Pick<OtpFlowEntry, 'login' | 'otpContext' | 'phone' | 'phoneFromClient'>,
  nowMs: number = Date.now()
): string {
  const state = getState();
  // SINGLE-PENDING: a new code supersedes any outstanding one — the old flowId
  // becomes unverifiable, and the map can never grow past one entry.
  state.flows.clear();
  const flowId = crypto.randomUUID();
  state.flows.set(flowId, { ...entry, createdAt: nowMs, attempts: 0 });
  return flowId;
}

/**
 * Look up a pending flow. Unknown or expired → `undefined` (expired entries
 * are pruned as a side effect). Does NOT consume the entry — see the module
 * doc comment for why a failed verify must keep the flow alive.
 */
export function getFlow(flowId: string, nowMs: number = Date.now()): OtpFlowEntry | undefined {
  const { flows } = getState();
  pruneExpired(flows, nowMs);
  return flows.get(flowId);
}

/**
 * Count one failed verify attempt against a flow; at {@link MAX_VERIFY_ATTEMPTS}
 * the flow is deleted (the next verify reads as expired → "Request a new
 * code"). No-op for an unknown/expired/already-deleted flowId.
 */
export function recordFailedAttempt(flowId: string): void {
  const { flows } = getState();
  const entry = flows.get(flowId);
  if (!entry) return;
  entry.attempts += 1;
  if (entry.attempts >= MAX_VERIFY_ATTEMPTS) flows.delete(flowId);
}

/** Remove a flow — called by the verify route after a successful verification. */
export function deleteFlow(flowId: string): void {
  getState().flows.delete(flowId);
}
