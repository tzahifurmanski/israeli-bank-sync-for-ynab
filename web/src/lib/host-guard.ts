/**
 * The request checks that need no route: is the request addressed to this machine by a
 * loopback name, and does the browser say it came from another site.
 *
 * WHY THE `Host` HEADER. The app is meant to be reachable from this machine only. Two attacks
 * arrive with a foreign name in `Host`:
 *   - DNS rebinding. A page on `evil.example` re-points that name at 127.0.0.1. Its requests
 *     then land here, and the browser treats them as same-origin, so no cross-site check
 *     fires. The one thing that still differs is the `Host` header: `evil.example:3141`.
 *   - Another device on the network, addressing the laptop by its LAN address.
 *
 * The header is the ONLY place to look. `request.url` is not: Next builds it from the server's
 * own configured hostname, never from the header, so it reads `localhost` whoever is asking.
 * The first origin guard checked the URL's hostname and could therefore never fire
 * (docs/decisions/0068-*).
 *
 * This module imports nothing, so the proxy (`src/proxy.ts`) and the route guard can both use
 * it in any runtime.
 */

/** Exactly a loopback name with an optional port. Anything else, including a name that merely
 *  contains one (`localhost.evil.example`, `127.0.0.1.evil.example`), is not this machine. */
const LOOPBACK_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/** The 403 bodies. Fixed text: what was rejected is the caller's own input, never echoed. */
export const HOST_REJECTED = 'request rejected: unexpected Host header';
export const CROSS_SITE_REJECTED = 'cross-origin request rejected';

/** Whether a `Host` header (or a URL's `host`) names this machine. A missing one does not. */
export function isLoopbackHost(host: string | null): boolean {
  return host !== null && LOOPBACK_HOST_PATTERN.test(host);
}

/**
 * Whether a browser marked the request as coming from another site. `Sec-Fetch-Site` is set by
 * the browser and cannot be forged by page script: `same-origin` is the app itself, `none` is
 * the user typing the address or using a bookmark. `cross-site` and `same-site` (another port
 * on this machine) are someone else. A client that sends no such header (curl, the launcher's
 * probe, an old browser) is not judged here.
 */
export function isFromAnotherSite(secFetchSite: string | null): boolean {
  return secFetchSite !== null && secFetchSite !== 'same-origin' && secFetchSite !== 'none';
}

/**
 * Whether a browser marked the request as the user opening a page in a tab: a GET navigation
 * of the top-level document. A frame, an `<img>`, a `fetch()` and a form POST are not.
 */
export function isTopLevelNavigation(
  method: string,
  secFetchMode: string | null,
  secFetchDest: string | null
): boolean {
  return method === 'GET' && secFetchMode === 'navigate' && secFetchDest === 'document';
}
