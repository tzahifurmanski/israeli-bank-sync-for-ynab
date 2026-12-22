/**
 * The request guard every API route handler calls first.
 *
 * This is a single-user local app. The same-origin policy does not stop another site's page
 * from SENDING a request to localhost, and a DNS-rebound page's requests land on 127.0.0.1
 * while its browser believes they are same-origin. So each handler checks, before anything
 * else, that the request is addressed to this machine and does not come from another site.
 *
 * Call it as the first statement of every handler, GET included:
 *
 *     const rejected = requireSameOrigin(request);
 *     if (rejected) return rejected;
 *
 * `route-guard-coverage.test.ts` fails for any handler that does not open with exactly that.
 * `web/src/proxy.ts` makes the Host check for pages and static files too; this guard is
 * what still holds for the API if the proxy is skipped.
 *
 * Who is let through with no browser headers at all: a client that sends a loopback `Host` and
 * neither `Sec-Fetch-Site` nor `Origin` (curl, the launcher's probe). Such a client is already
 * running on this machine, and nothing here could stop it.
 *
 * Another local app on a different port is `same-site`, not `same-origin`, and is refused by
 * any browser that sends fetch metadata. The `Origin` fallback is reached only by a browser too
 * old to send `Sec-Fetch-Site`, and accepts only `http://` + the request's own `Host`.
 */
import { NextResponse } from 'next/server';
import { CROSS_SITE_REJECTED, isFromAnotherSite, isLoopbackHost } from './host-guard';
import { logRejectedRequest, type RejectReason } from './rejected-request';

function rejected(request: Request, reason: RejectReason): NextResponse {
  logRejectedRequest('route', reason, request.method);
  return NextResponse.json({ error: CROSS_SITE_REJECTED }, { status: 403 });
}

/**
 * A 403 to return at once, or `null` when the request may proceed.
 *
 * 1. The `Host` header must be present and a loopback name (see `./host-guard`). A foreign
 *    name is a DNS-rebound page or another device. NO `Host` at all is refused as well: real
 *    HTTP/1.1 always carries one, and the request that does not is an internal sub-request.
 *    Next's image optimizer made exactly that from cross-site traffic
 *    (`/_next/image?url=/api/…`, relayed with the caller's method and no headers).
 * 2. If `Sec-Fetch-Site` is present (every current browser sends it) it decides:
 *    `same-origin` and `none` pass, anything else is refused.
 * 3. Otherwise, if `Origin` is present it must equal `http://` + the request's own `Host`
 *    (scheme, host and port). Another port, another scheme (`https:`, `tauri:`), a malformed
 *    value and `null` are all refused.
 * 4. Otherwise the request passes (see "no browser headers" above).
 */
export function requireSameOrigin(request: Request): NextResponse | null {
  if (!isLoopbackHost(request.headers.get('host'))) {
    return rejected(request, 'host');
  }

  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite !== null) {
    return isFromAnotherSite(secFetchSite) ? rejected(request, 'another-site') : null;
  }

  const origin = request.headers.get('origin');
  if (origin !== null) {
    return origin === `http://${request.headers.get('host')}`
      ? null
      : rejected(request, 'another-origin');
  }

  return null;
}
