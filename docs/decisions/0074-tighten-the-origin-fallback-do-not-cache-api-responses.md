# 74. Tighten the Origin fallback; do not cache API responses; record the guard's limits

- **Status:** Active
- **Date:** 2026-10-06
- **Area:** Credentials and security
- **Amends:** [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md)

**Context.** The security reviews of [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md) left a list of low findings, agreed on 2026-10-06 to go into one follow-up (YNA-157). None was a way in. Each was a place where the guard was looser than it needed to be, a test that could miss a regression, or a sentence in the docs that claimed more than the code does.

- **The `Origin` fallback accepted any scheme and any port on a loopback host.** It is reached only when a browser sends no `Sec-Fetch-Site`, which means an old browser. There, `http://localhost:3000` (another local app) or `tauri://localhost` passed.
- **API responses carried no cache header**, so bank rows and review sessions could land in the browser's disk cache.
- **The e2e probe for the image-optimizer relay targeted a mutating route** (`/api/credentials/reload`). Run locally against a reused server still on an old build, that would be a real credentials reload.
- **The test that pins `-H 127.0.0.1` had blind spots**: a start with no flag outside a package script, a directory argument before the flags, two `-H` flags, and `-H 127.0.0.10`.
- **The test that pins the route guard walked `web/src/app` only and matched the guard by name.** A `pages` directory, a server action, or a local function named `requireSameOrigin` would have passed it.

**Decision.**
1. **The `Origin` fallback is exact.** With no `Sec-Fetch-Site`, a present `Origin` must equal `http://` plus the request's own `Host` header: same scheme, host and port. Everything else about the guard is as [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md) left it: a request with neither header still passes (a command-line client, the launcher's probe), and `Sec-Fetch-Site` still decides when it is present.
2. **`Cache-Control: no-store` on `/api/:path*`**, set in `web/next.config.ts` beside the other headers and pinned by the headers test.
3. **The relay probe targets a read-only route** (`/api/credentials/status`). Only the outer 404 is asserted.
4. **`src/ci/loopback-bind.test.ts` checks every `next dev` and `next start`** it finds in command position, and requires exactly one host flag whose value is exactly `127.0.0.1`. The checker is a pure function with a table of cases, including the four blind spots.
5. **`route-guard-coverage.test.ts` also fails** when a `pages` directory exists, when any file under `web/src` carries a `'use server'` directive, and when a route's `requireSameOrigin` is not the one imported from `@/lib/origin-guard`.

**The guard's limits, recorded here because [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md) did not spell them out.**
- A cross-site top-level navigation passes the middleware for **any** path, not only pages. That is what lets a link or a bookmark open the app. It is safe only while every GET route is free of side effects.
- A URL the user opens themselves, including one that redirects here, arrives with `Sec-Fetch-Site: none`. Same consequence: **a GET route must never change anything.**
- With `-H 127.0.0.1`, the URL that Next builds for a request reads `127.0.0.1`, not `localhost`. Nothing may read the host from `request.url`; the `Host` header is the only source.
- Under `next dev` only, a cross-site top-level GET still reaches Next's own development endpoints, the editor-launch one among them, before the middleware runs. They expose source, not sessions or credentials. The production build does not have them.
- The bind test cannot see a server started from a hand-typed command, or one named only in markdown.

**Alternatives considered.**
- Drop the `Origin` fallback and refuse every request that carries `Origin` but no `Sec-Fetch-Site`. Not done: only an old browser reaches the fallback, and an exact match costs nothing while still letting such a browser use the app.
- Set `no-store` per route. Rejected: one rule in the config cannot be forgotten by the next route.

**Consequences.**
- Opening the app on one loopback name and calling it on another (`localhost` page, `127.0.0.1` API) is refused on the fallback path. Current browsers never reach that path.
- The comparison is exact text. A client that changed the case of `Host` would be refused on the fallback path only.
- A new GET route that changes state would be reachable by a cross-site navigation. The rule "GET routes are free of side effects" is now written down; nothing enforces it mechanically.
