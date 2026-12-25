import { YnabClient } from '@ynab-client';
import { demoYnabBaseUrl, isDemoMode, readDemoMarker } from '@sync/demo-mode';
import { logEvent } from '@sync/log-file';
import { ynabCallLogger } from '@sync/ynab-call-log';
import { getYnabToken } from './credentials';
import { getProjectRoot } from './project-root';

let client: YnabClient | null = null;
let clientToken: string | null = null;
let clientBaseUrl: string | undefined;

/**
 * Where this server's YNAB calls go: `undefined` (the real API) unless demo mode is on, when it
 * is the demo launcher's loopback stand-in. `demoYnabBaseUrl` refuses, before any request, a
 * token that is not the demo one, a missing or non-loopback URL, and a URL other than the one
 * the launcher recorded in the demo root it created (DECISIONS #129). `getProjectRoot()` checks
 * that root first.
 */
function baseUrlFor(token: string): string | undefined {
  if (!isDemoMode()) return undefined;
  return demoYnabBaseUrl(process.env, token, readDemoMarker(getProjectRoot()));
}

/**
 * Returns a singleton YnabClient instance, built from the token loaded once at
 * startup into `./credentials` (see `instrumentation.ts`) — no more per-call
 * `op read`. Throws {@link CredentialsNotLoadedError} if credentials aren't
 * ready yet (the `credentials-gate.tsx` gate keeps routes from being hit
 * before that, but callers reaching this directly still get a clear error
 * instead of a stale/undefined client).
 *
 * Rebuilds the client if the token changes (e.g. after `updateBankField`/
 * reload rotates it) by comparing against the token used to build the last
 * instance — a reset callback into `./credentials` would create an import
 * cycle, so this token-comparison approach avoids that. `client` living at
 * module scope (not globalThis) is fine: `YnabClient` is a stateless HTTP
 * wrapper, so per-route-segment duplication in Next dev costs nothing.
 *
 * Each call it makes is logged (`ynab.call`), under the request that made it.
 *
 * In demo mode the client targets the demo's stand-in YNAB (`baseUrlFor`), checked on every
 * call, never cached past a change of token or address.
 */
export function getYnabClient(): YnabClient {
  const token = getYnabToken();
  const baseUrl = baseUrlFor(token);
  if (!client || clientToken !== token || clientBaseUrl !== baseUrl) {
    client = new YnabClient({
      accessToken: token,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      onCall: ynabCallLogger(logEvent),
    });
    clientToken = token;
    clientBaseUrl = baseUrl;
  }
  return client;
}
