/**
 * The request a route handler receives from the app's own page, for tests that call a handler
 * directly.
 *
 * Next hands a route two things the request guard (`../origin-guard`) reads: a URL built from
 * the server's own hostname, and the `Host` header exactly as the client sent it. A bare
 * `new Request('http://localhost/…')` has no `Host` header. Only an internal sub-request looks
 * like that, and the guard refuses it. Build route requests here, so every route test sends the
 * shape a real server sees.
 */

/** The name the owner's browser addresses the app by. */
export const APP_HOST = 'localhost:3141';

/** A request for `path` (starting with `/`), with the app's own `Host` unless `init` sets one. */
export function routeRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', APP_HOST);
  return new Request(`http://${APP_HOST}${path}`, { ...init, headers });
}
