# 68. Bind to loopback and check the Host header on every request

- **Status:** Amended by [#74](0074-tighten-the-origin-fallback-do-not-cache-api-responses.md), [#117](0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md)
- **Date:** 2026-10-05
- **Area:** Credentials and security
- **Amends:** [#56](0056-guard-every-mutating-route-with-a-same-origin-check.md)
- **Since then:** The `Origin` fallback accepts only `http://` plus the request's own `Host`, API responses are sent with `Cache-Control: no-store`, and the guard's remaining limits are written down ([#74](0074-tighten-the-origin-fallback-do-not-cache-api-responses.md)). Since Next 16 the middleware is `web/src/proxy.ts`, with the same two checks in the same order, running in the Node.js runtime; the production build has no edge entry any more ([#117](0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md)).

**Context.** The app holds bank credentials in memory and can write to the budget. It is meant to be reachable from the owner's machine only. A review on 2026-10-05 (YNA-121) found four ways it was not:

- **The server listened on every network interface.** `next start` and `next dev` do that unless given `-H`. A device on the same network could connect, and a request with no browser headers passed the route guard, so `curl` from another machine could read every session and drive sync, row edits and import.
- **The GET routes had no check at all.** Only mutating routes called the guard ([#56](0056-guard-every-mutating-route-with-a-same-origin-check.md)). The GET routes return session and budget data. A DNS-rebound page is same-origin as far as its browser can tell, so it could read them.
- **The guard's rebinding check could not fire.** It took the request's host from `request.url`. Next builds that URL from the server's own configured hostname, not from the `Host` header, so it read `localhost` for every request. The unit test that covered it built a request with the attacker's name in the URL, a shape Next never produces.
- **Next's image optimizer relayed requests to the routes.** A request for `/_next/image?url=/api/…` makes Next call that route itself, with the caller's method and no headers. A request with no headers passed the guard. So a page on any other site could make the owner's browser trigger a route that needs no request body, such as the credentials reload.

What was observed before the fix:
- The live app's port accepted a TCP connection on the machine's network address. No request was sent to the live app.
- On a private server running the old code, a POST carrying `Host: evil.example` was served.
- On a private `next dev` server running the old code, the log showed a cross-site POST refused with 403 when sent directly, and the same POST answered 200 by the route when sent through `/_next/image`. In production mode the relay was accepted the same way, but that server does not log requests, so the route was not observed running there.
- The GET routes had no guard call in their source. A rebound page reading them was not staged in a browser.

**Decision.**
1. **Bind to the loopback interface.** Every command that starts the server passes `-H 127.0.0.1`: the launcher through `nextStartArgs` in `src/launcher/server-args.ts`, the `dev` and `start` scripts in `web/package.json`, the second end-to-end server in `web/playwright.config.ts`, and the dependency-triage boot check. Next has no setting that fixes the address once for both commands, so the flag is repeated and a test sweeps the repository for a command that lacks it.
2. **Check the `Host` header in a middleware**, `web/src/middleware.ts`, with no `matcher`. A request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]`, with an optional port, gets a 403. A request with no `Host` gets one too. This is the only check that covers pages and static files.
3. **Refuse cross-site requests in the same place, whatever the path.** A request a browser marks as `cross-site` or `same-site` gets a 403, unless it is a top-level GET navigation: the owner opening a page by a link from somewhere else. The rule does not look at the path. An earlier draft applied it to paths starting with `/api/`, and Next decodes a path before it matches a route, so a rule keyed on the spelling of a path is one a different spelling can step around.
4. **Put the guard in every route handler, GET included, and make it strict.** `requireSameOrigin` is the first statement of each handler. It requires a loopback `Host`, and it now refuses a request with no `Host` at all: real HTTP/1.1 always carries one, and the request that does not is an internal sub-request. It refuses any cross-site request, navigations included. This is the check that holds for the API if the middleware is ever skipped.
5. **Switch the image optimizer off** (`images.unoptimized`). `/_next/image` becomes a 404, so it can relay nothing. The app has no optimized images.
6. **Forbid framing.** Every response carries `X-Frame-Options: DENY` and `frame-ancestors 'none'`, plus `nosniff` and `Referrer-Policy: no-referrer`. The header naming the framework is off.
7. **Make `next dev` block cross-origin requests to its own endpoints** (`allowedDevOrigins: []`). Left unset, Next only warns.

**Alternatives considered.**
- Only bind to loopback. That stops other devices and does nothing about DNS rebinding or a cross-site page, where the browser on this machine makes the request.
- Only check the header. A device on the network can send any `Host` it likes with `curl`. Binding is what stops it.
- Compare the port as well as the name. Not done: the server listens on one port, so a request that reached it used that port. The name is the part an attacker controls.
- Only a middleware, with no check in the routes. Next has shipped a middleware bypass before (CVE-2025-29927, fixed long before the pinned version), and a `matcher` added later would silently take paths out of reach. The data and the writes get their own check.
- Only the check in the routes, with no middleware. That leaves pages and static files open to rebinding, and it is the arrangement in which the GET routes were forgotten.
- Keep the image optimizer and block `/_next/image` in the middleware. Rejected: the inner request is the dangerous one, and a rule on the outer path is another rule keyed on a path's spelling. Removing the endpoint removes the relay.
- A login or a token. Not needed for a single-user app on its owner's machine once nothing else can reach it.
- A full content security policy for scripts. Not done here: Next's own inline scripts would need a nonce on every response.

**Consequences.**
- The app is reached as `http://localhost:3141` or `http://127.0.0.1:3141`. The `Host` check also accepts the name `[::1]`, but the server listens on the IPv4 loopback address only, so that address is refused at the socket. A machine name or a network address gets a 403, or no connection at all.
- A page opened from a link on another site still loads. Nothing else from another site is served: not an API call, not a framed page, not a static file.
- A client that sends a loopback `Host` and no browser headers (curl, the launcher's probe) is let through. It is already running on this machine. That includes other accounts on the machine and local containers, which this decision does not try to stop.
- Every test that calls a route handler directly has to send a `Host`. They build requests with `routeRequest` in `web/src/lib/test-support/route-request.ts`.
- A `next/image` added later is served as a plain `<img>`, with no resizing.
- A middleware gives the production build an edge-runtime part, and the boot hook is compiled for it as well. The throwing stand-in for the credentials module in `web/next.config.ts` used to matter under `next dev` only. It is now part of the production build.
- **Known limits.**
  - Under `next dev`, Next serves its own development endpoints (source maps, the editor launcher, hot reload) before the middleware runs. Decision item 7 blocks a cross-origin request to them. A DNS-rebound page sends no `Origin` on a GET and still reaches them. They expose source code and development tooling, not sessions or credentials, and the owner's app runs `next start`, where they do not exist.
  - Next answers a few malformed paths (repeated slashes, a trailing slash) with a redirect before the middleware runs. The redirect carries no data and none of the headers from item 6.
  - A request carrying Next's preview-mode secret skips the middleware. The secret is in the build output on this machine and is never sent to a client. The route guard still applies.
- The tests that keep this true:
  - `web/src/lib/host-guard.test.ts`, `web/src/middleware.test.ts` and `web/src/lib/origin-guard.test.ts`, with requests shaped the way Next delivers them: a loopback URL, and the foreign name in the header. The middleware test also fails if the file gains a `matcher`.
  - `web/src/lib/route-guard-coverage.test.ts`. It calls every exported handler of every route with four requests that must be refused: cross-site, a foreign `Host`, a foreign `Host` that claims to be same-origin, and no headers at all. It also reads each handler's source and fails unless the guard call is its first statement, because a handler that did its work first would return the same 403. It fails if a route handler file exists that it did not find. It used to search each file for the guard's name, which a route that imported the guard and never called it would pass (YNA-82).
  - `web/src/lib/security-headers.test.ts`, for the headers, the image optimizer and the development setting.
  - `src/ci/loopback-bind.test.ts`, which sweeps every script, config and workflow file for a command that starts the server without the flag. It cannot see a command typed by hand or one written in a markdown document.
  - `web/e2e/host-guard.spec.ts`, which sends real HTTP with forged headers to the running servers, and checks that neither end-to-end server accepts a connection on a non-loopback IPv4 address. It runs against `next dev`.
- The lessons are in `docs/LESSONS.md`: a guard was "proven" by a fixture that matched the guard's own assumption and not what the framework delivers, and "no browser headers" was read as "not a browser" when the framework itself produces such requests.
