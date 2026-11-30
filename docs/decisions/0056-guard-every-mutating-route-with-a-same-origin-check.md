# 56. Guard every mutating route with a same-origin check

- **Status:** Amended by [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md)
- **Date:** 2026-07-24
- **Area:** Credentials and security
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 32 and not written down at the time. This record is assembled from the sources listed at the end.
- **Since then:** The check against DNS rebinding did not work as built. It read the request URL, which Next.js fills from the server's own host name and not from the request. The guard now reads the `Host` header and refuses a request that has none, every handler calls it and not only the mutating ones, a middleware makes the same check for pages and static files, and the server listens on the loopback interface only ([#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md)).

**Context.** The app's POST and PATCH routes start real bank scraping and write to YNAB. From the commit that introduced the guard: "Any open browser tab can silently POST to localhost, and DNS-rebinding lets a page treat an attacker hostname as same-origin while the request actually reaches 127.0.0.1", so "'only reachable from localhost' was not a security boundary".

**Decision.** Every POST, PATCH, PUT and DELETE handler calls `requireSameOrigin(request)` as its first line (`web/src/lib/origin-guard.ts`). The checks, in order:
1. The request's own hostname must be a loopback name.
2. If the browser sent `sec-fetch-site`, it must be `same-origin` or `none`.
3. Otherwise, if there is an `origin` header, its host must be a loopback name.
4. A request with neither header is allowed.

**Alternatives considered.** No token or login was discussed in the record. One trade-off is recorded: a request with neither header (curl, a script, a test) passes, because "a local attacker with exec access has already won".

**Consequences.**
- `web/src/lib/route-guard-coverage.test.ts` fails when a mutating route file does not contain the call. It checks the text of the file, not the behaviour.
- Another local app on a different port is rejected, for browsers that send fetch metadata.
- The guard never logs a request body.
- GET routes were not in scope of this decision.

**Sources.** `web/src/lib/origin-guard.ts`, header comment; commit `1439f41`; `docs/STATUS.md`, entry "Standalone app — PR 1" (2026-07-24).
