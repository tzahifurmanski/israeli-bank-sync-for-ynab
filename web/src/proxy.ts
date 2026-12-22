/**
 * The two checks every request passes before a page, a route or a static file is served. Neither
 * looks at the path, so no spelling of a path can step around them.
 *
 *   1. The `Host` header must be a loopback name. This is the only defence against DNS
 *      rebinding for pages and static files. See `./lib/host-guard` for why the header and not
 *      the request URL.
 *   2. A request a browser marks as coming from another site is refused, unless it is the owner
 *      opening a page by a link from elsewhere (a top-level GET navigation). A page holds no
 *      data until it calls the API.
 *
 * Every API route handler runs `requireSameOrigin` (`./lib/origin-guard`) itself as its first
 * statement, GET included. That is the same Host check, and a stricter cross-site check with
 * no exception for navigations, made where Next has already resolved the route. A route
 * therefore still refuses a foreign request if this file is ever skipped.
 *
 * This is Next 16's `proxy` convention, the renamed `middleware` (DECISIONS #117). It runs in
 * the Node.js runtime, which Next fixes for a proxy; the checks are the ones the edge-runtime
 * middleware made, in the same order.
 *
 * There is deliberately no `config.matcher`: an unmatched path would be an unguarded path
 * (pinned by `proxy.test.ts`).
 */
import { NextResponse, type NextRequest } from 'next/server';
import {
  CROSS_SITE_REJECTED,
  HOST_REJECTED,
  isFromAnotherSite,
  isLoopbackHost,
  isTopLevelNavigation,
} from './lib/host-guard';
import { logRejectedRequest } from './lib/rejected-request';

function refuse(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 403 });
}

export function proxy(request: NextRequest): NextResponse {
  const { headers, method } = request;

  if (!isLoopbackHost(headers.get('host'))) {
    logRejectedRequest('proxy', 'host', method);
    return refuse(HOST_REJECTED);
  }

  if (
    isFromAnotherSite(headers.get('sec-fetch-site')) &&
    !isTopLevelNavigation(method, headers.get('sec-fetch-mode'), headers.get('sec-fetch-dest'))
  ) {
    logRejectedRequest('proxy', 'another-site', method);
    return refuse(CROSS_SITE_REJECTED);
  }

  return NextResponse.next();
}
