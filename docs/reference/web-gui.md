# Web app — reference

How the web app in `web/` works: its pages, routes, guards, the sync pipeline it starts, and the
review and import screens. The one-line rules are in [AGENTS.md](../../AGENTS.md); this file
holds the detail behind them and the reasons, each citing its decision (`DECISIONS #n`, see the
[index](../DECISIONS.md)). Read it before changing the web app. [ARCHITECTURE.md](../ARCHITECTURE.md)
is the deeper tour.

## Contents

- [Stack and bundler](#stack-and-bundler)
- [Pages and the journey](#pages-and-the-journey)
- [Error screens](#error-screens)
- [API routes, bodies and errors](#api-routes-bodies-and-errors)
- [Reachable from this machine only](#reachable-from-this-machine-only)
- [Dashboard data](#dashboard-data)
- [The sync screen and its runner](#the-sync-screen-and-its-runner)
- [The real sync pipeline](#the-real-sync-pipeline)
- [Configuration errors](#configuration-errors)
- [Multi-account review](#multi-account-review)
- [Review rows](#review-rows)
- [Amount text](#amount-text)
- [Shared sync code](#shared-sync-code)
- [Session files, locking and atomic writes](#session-files-locking-and-atomic-writes)
- [Logs](#logs)
- [Scenario suite](#scenario-suite)

## Stack and bundler

The web app is the transaction review GUI: it reviews, edits, categorises and imports staged
transactions. Next.js 16, React 19, Tailwind v4, Zustand and shadcn/ui. Run it with
`npm run dev:web` → http://localhost:3141.

**Webpack, not Turbopack (DECISIONS #117).** Next 16 defaults to Turbopack, which ignores
`next.config.ts`'s `webpack` function: the `.js`→`.ts` aliases, the patch files as cache build
dependencies (DECISIONS #93) and the edge stub. So every `next dev` and `next build` passes
`--webpack`: the `dev`/`build` scripts in `web/package.json` and both Playwright servers.
`src/ci/webpack-bundler.test.ts` sweeps for one that does not.

- Without the flag (measured on 16.4.6), `next build` refuses to start, and `next dev` cannot
  resolve the shared modules' `.js` imports and exits. `next start` takes no bundler flag.
- `experimental.agentUpgrade` is off. On, every build and dev start asks registry.npmjs.org
  about advisories, which can hold or stop the command.
- `agentRules` is off. On, `next dev` under a coding agent writes `web/AGENTS.md`.

**Generated and hand-kept config files.** Next 16 flips `web/next-env.d.ts` between
`.next/types` and `.next/dev/types` on every build or dev run; that file is ESLint- and
Prettier-ignored. Next does not rewrite `web/tsconfig.json`: the file `extends`
`../tsconfig.strict.json` (DECISIONS #136), and Next's `writeConfigurationDefaults` leaves a
tsconfig with `extends` alone. So the options Next requires (`jsx: react-jsx`, `module: esnext`,
bundler resolution, `isolatedModules`, the `next` plugin, the `.next/types` and
`.next/dev/types` includes) are committed by hand, and a later Next that requires a new one will
not add it itself.

**Fonts.** Fonts are committed `.woff2` files (DECISIONS #88). Prove an offline build from a
deleted `web/.next`, because webpack's cache hides a fetch. Prove which font draws a script by
its measured width, never by `document.fonts` (DECISIONS #91).

## Pages and the journey

The sync pipeline (`scripts/sync-cli.ts`, spawned by `POST /api/sync`) writes a session JSON to
`data/sessions/{id}.json`. The person reviews, edits and categorises it in the GUI, then imports
it to YNAB.

| Page | What it is |
|---|---|
| `/` | The dashboard: the account command centre, from `GET /api/dashboard` |
| `/sessions` | The list of sync sessions |
| `/session/[id]` | One session's review |
| `/sync` | The journey's "watch it happen" screen |
| `/review?accounts=…` | The multi-account review and cross-account import: account chips, "N transactions · M accounts", a sticky import footer |

The connected flow is **Dashboard → `/sync` → `/review?accounts=…` → import → calm
Dashboard**.

- Routes are the states. Durable scope rides in `?accounts=`.
- Ephemeral state lives in `web/src/stores/journey-store.ts` (`plan`, `syncScope`,
  `lastImportedScope`, `syncMonths`, `launchMonths`, `reviewNotices`).
- Close-the-loop: the dashboard re-fetches `/api/dashboard` on mount (server truth). It never
  mutates account state on the client.

Before any page, two gates in the root layout. `CredentialsGate` holds the app until the
logins are read from 1Password. Inside it, `YnabAcknowledgementGate` shows YNAB's third-party
notice (the text YNAB's terms ask every program using its API to show once and have
acknowledged) until the person clicks "I understand", once per notice: `GET`/`POST
/api/acknowledgement`, recorded in `data/ynab-acknowledgement.json`. The server holds the same
rule without the screen: `getYnabToken()` and `startSyncJob()` answer 428 before it. Each of
the gate's requests gives up after `ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS` (15 s) and shows its
fixed failure text with "Try again", so a server that never answers leaves no blank page. Demo
mode renders neither the notice nor the check (DECISIONS #158).

## Error screens

Three screens render `components/error-screen.tsx`:

- `app/error.tsx`: a page failed to render. It sits inside the root layout, so the demo banner
  and the credentials gate stay.
- `app/global-error.tsx`: the root layout itself failed. It has its own `<html>`/`<body>`, the
  app's fonts and styles, a `<title>`, and a plain-anchor link home, since the client router is
  part of what failed.
- `app/not-found.tsx`: every unmatched address, a 404.

The root layout and `global-error.tsx` also render `components/app-footer.tsx` (`AppFooter`: the
non-affiliation, licence and source notice, fixed text from `src/sync/product.ts`), so every page
carries it. The in-layout error screens get it from the layout.

**Fixed text only.** An error can quote bank text, a payee or a path, so no screen shows its
message, its stack or any other field. The one value shown is a "Reference …": Next's `digest`,
when `errorReference` sees a short token (`[A-Za-z0-9_-]{1,64}`), or else the start of the trace
id of the page's own report. "Try again" calls
Next's `retry` (stable since 16.3: it refreshes the route, then renders the segment again;
`reset` only re-renders).

**Logging (DECISIONS #172).** An error in the page has no digest. `useErrorReference` reports it
through `reportBrowserError` (`lib/browser-errors.ts`) and shows the reference once the server has
the report. React hands an error a boundary caught to nobody else, so `BrowserErrorReporter`, in the
root layout, takes only what no screen caught: `error` and `unhandledrejection` on the window. Each
different error is sent once per page load, ten at most. What is sent is `ClientErrorReport`
(`lib/client-error-report.ts`): never the message, and nothing for an aborted request or an error
whose places are all in an extension. A request that fails on the server reaches the log through `instrumentation.ts`'s `onRequestError` →
`logRequestError` (`server-boot.ts`): the route's pattern, never its address, plus the digest the
screen shows.

There is no `loading.tsx`: every page is a client component with its own spinner, and a root one
would wrap every page in a Suspense boundary for nothing.

Tests: `src/app/{error,global-error,not-found}.test.tsx` render the page error inside Next's real
`ErrorBoundary` and assert that a sentinel in the thrown message is absent from `innerHTML`.
`web/e2e/error-screens.spec.ts` checks that an unknown address answers 404 with the screen, and
that a session whose row lists are `null` makes `/session/[id]` throw and shows the screen with no
error text in `document.body.innerText`.

## API routes, bodies and errors

The routes live in `web/src/app/api/`. [ARCHITECTURE.md](../ARCHITECTURE.md) has the full table
and `docs/openapi.yaml` the shapes.

- `setup`: the local doctor checks, with the 1Password check on a separate click.
- `dashboard`, `sessions[/id][/import][/close]`, `sessions/[id]/transaction/[rowId]` and `/bulk`,
  and `sessions/[id]/ignored/[rowId]/restore`.
- `sync`, `sync/status` and `sync/cancel` (the real sync pipeline below).
- `credentials/status`, `credentials/reload` and `credentials/persist`.
- `ynab/accounts`: transfer targets, `{id,name,transferPayeeId}`.
- `client-errors`: an error in a page, as a closed shape with no message (DECISIONS #172).
- `onezero/otp/request` and `onezero/otp/verify`: the origin-guarded in-app OneZero token
  refresh. The token and the `otpContext` never appear in any response.

**Every handler runs in `observeRoute(request, 'METHOD /api/…', handler)`** (DECISIONS #172), after
the guard. It continues the page's trace, answers with it in `x-trace-id`, and writes one record for
each write and each answer of 400 or more. A failure a route words itself is
`refusal(status, message, body?)`, never a hand-made `NextResponse` with an error status.
`route-observed-coverage.test.ts` reads both. An `ApiError` whose message names something private
passes `{ logAs }`, the text the log gets instead.

**A page calls the app only through `apiFetch`** (`web/src/lib/api-fetch.ts`; DECISIONS #172), held by
`client-fetch-coverage.test.ts`. `failureText(response, serverText, fallback)` words a failure: a
refusal the server worded (a 4xx) stays as it is, and anything else ends with its reference.

**Bodies are parsed, never cast (DECISIONS #75).**

- Malformed JSON is a 400 through the shared `parseJsonBody` or `parseJsonObjectBody`
  (`web/src/lib/api-errors.ts`).
- The row PATCH route goes through `sanitizeRowUpdate` (`web/src/lib/sanitize-row-update.ts`):
  per-field type and nullability, `reviewStatus` ∈ `REVIEW_STATUSES`, split lines rebuilt field
  by field, unknown keys dropped. A problem names the field and never echoes the value: 400
  `{ error: 'Invalid row update', problems: string[] }`.
- The bulk route never echoes an invalid `action`.
- The income-only rejection text comes from one builder, `incomeOnlyMessage`
  (`src/sync/category-policy.ts`), shared by the row route and the import route.

**Every catch-all is `errorResponse(error, fallback, { notFound? })`** (`web/src/lib/api-errors.ts`):

- An `ApiError` renders its own status, message and body.
- An `ENOENT` is a 404 only when the caller passes `notFound`. The session routes that resolve an
  id pass `'Session not found'`; the list route, whose store never throws ENOENT, does not; the
  `dashboard`, `sync` and `ynab/*` routes never do. So a spawn or config ENOENT is a logged
  generic 500, never a "missing session".
- Anything else is rendered as the generic fallback, with its cause in the request's record. An invalid session
  id is a 400 that does not echo it.
- Text a route stores per row (the import route's `errors[]`) goes through `describeError`
  (redacted).
- `POST /api/sync` adds one deliberate branch: `SyncAlreadyRunningError` → 409 `{ error, jobId }`
  (an `ApiError` with a fixed text).
- The OneZero OTP routes show a fixed text per `OneZeroOtpError` kind (`onezero-otp-failure.ts`);
  any other failure is the generic fallback.

**What `route-error-coverage.test.ts` reads.** `web/src/lib/route-error-coverage.test.ts` parses
each `route.ts` and each import stage directory (`ROUTE_STAGE_DIRS`). It fails on a body read on
the request (`request.json(`, `.json()`, `.text()` and the like; a body goes through
`parseJsonBody` or `parseJsonObjectBody`), on a caught error turned into text
(`error instanceof Error ? error.message`, any read of a caught value's `.message`, `String(e)`,
a template, `JSON.stringify`) and on a hand-rolled `status: 500` (DECISIONS #75, #135). Its
rules are textual and deliberately narrow; its header says what slips past.

**The import route's sequence (DECISIONS #135).** The route file holds only its sequence: the
guard, one awaited `mutateSession` whose callback gets the YNAB client and runs the stages, the
lost-save catch, the captures, the `ledgerCaptured` write, the prune, the answer. Its stages live
in `web/src/lib/import/`, and only `web/src/lib/import/captures.ts` reaches the capture stores.

**The budget id.** `getBudgetId()` is the one reader of `YNAB_BUDGET_ID`; a test fails on the
literal `'last-used'` anywhere else in `web/src`.

**Responses and origins.** API responses are `Cache-Control: no-store` (`web/next.config.ts`).
The `Origin` fallback accepts only `http://` and the request's own `Host` (DECISIONS #74).

## Reachable from this machine only

The server answers only this machine (DECISIONS #68). Four layers, each with its own test.

### Bind

Every command that starts the server passes `-H 127.0.0.1`: `nextStartArgs` in
`src/launcher/server-args.ts` for `npm run app`, the `dev`/`start` scripts in `web/package.json`,
and the :3142 server in `web/playwright.config.ts`. Without the flag `next dev` and `next start`
listen on every interface (`lsof -nP -iTCP:3141 -sTCP:LISTEN` shows `*:3141` instead of
`127.0.0.1:3141`). Next (15.5 and 16) has no config option or environment variable that sets the
address for both commands, so the flag is repeated. `src/ci/loopback-bind.test.ts` sweeps every
script, config and workflow file for a start command that lacks it; it cannot see Markdown or a
command typed by hand.

### The proxy

`web/src/proxy.ts` is Next 16's `proxy` convention, the renamed middleware. It always runs in the
Node.js runtime (DECISIONS #117) and has no `matcher`: an unmatched path would be unguarded, and
`proxy.test.ts` fails if the file exports a `config`. Never add a `web/src/middleware.ts` beside
it: Next refuses to build with both.

It has two rules, and neither reads the path:

- A `Host` header that is missing or not `localhost`/`127.0.0.1`/`[::1]` (optional port) → 403
  `request rejected: unexpected Host header`.
- A `Sec-Fetch-Site` of `cross-site` or `same-site` → 403 `cross-origin request rejected`, unless
  the request is a top-level GET navigation (`Sec-Fetch-Mode: navigate` +
  `Sec-Fetch-Dest: document`), which is the person following a link to a page.

The predicates are pure and live in `web/src/lib/host-guard.ts` (`isLoopbackHost`,
`isFromAnotherSite`, `isTopLevelNavigation`), so the proxy and the route guard share them.

### The route guard

`requireSameOrigin` is the first statement of every route handler, GET included. It requires a
loopback `Host` (a missing one is refused), then trusts `Sec-Fetch-Site` when present, then falls
back to `Origin`.

`route-guard-coverage.test.ts` calls every exported handler with four requests that must be
refused (cross-site; a foreign `Host`; a foreign `Host` claiming same-origin; no headers at all)
and parses each route file to confirm the guard call is the handler's first statement. It also
fails if a `route.*` file exists outside the ones it walks.

Route tests build requests with `routeRequest` (`web/src/lib/test-support/route-request.ts`),
which sets `Host: localhost:3141`. A bare `new Request(url)` has no `Host` and gets the guard's
403.

### Why the guards look the way they do

- **No image optimizer.** `images: { unoptimized: true }` makes `/_next/image` a 404. Left on,
  `/_next/image?url=/api/…` makes Next call that route itself with the caller's method and an
  empty header object (`fetchInternalImage` in `next/dist/server/image-optimizer.js`), so a page
  on any site could trigger a body-less route.
- **Read the host from the header, never from `request.url`.** Next builds `request.url` from the
  server's own configured hostname (`attachRequestMeta` in `next/dist/server/next-server.js`), so
  it reads `localhost` whoever is asking. A unit test that builds
  `new Request('http://evil.com:3141/…')` tests a shape Next never delivers.
- **Never key a request check on a path prefix.** Next decodes a path before it matches a route,
  so a literal prefix such as `/api/` is not what the router sees. The proxy's rules ignore the
  path, and each route makes its own check.
- **A realistic rebound request has no `Sec-Fetch-*` headers.** Browsers send fetch metadata only
  to a trustworthy URL, and `http://evil.example:3141` is not one. The foreign `Host` is the only
  sign; a rebound POST also carries the attacker's `Origin`.

### Headers and dev hardening

`headers()` in `web/next.config.ts` sends `X-Frame-Options: DENY`,
`Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer` on every path, refusals included. `poweredByHeader` is off.
`allowedDevOrigins: []` makes `next dev` block (not merely warn about) cross-origin requests to
its own endpoints (`security-headers.test.ts`). There is no script CSP: Next's inline scripts
would need a nonce.

### Known limits

- Under `next dev`, Next's own endpoints (source maps, the editor launcher, HMR) answer before the
  proxy, and a DNS-rebound GET with no `Origin` still reaches them. They serve source code only,
  and `next start` has none of them.
- Next answers `//` and trailing-slash paths with a 308 before the proxy.
- A request carrying the preview-mode secret from `.next/prerender-manifest.json` skips the proxy;
  the route guard still applies.

### The edge stub

The Node.js proxy gives the production build no edge part (`functions-config-manifest.json` lists
`/_middleware` with `runtime: nodejs`). `next dev` still compiles the boot hook for the edge, and
without the edge-stub alias every dev request is a 500
(`UnhandledSchemeError: Reading from "node:child_process"`), so the alias stays (DECISIONS #117).
The hook imports only `server-boot.ts` (DECISIONS #125), so the stub is
`server-boot.edge-stub.ts`.

### Checking it

`web/e2e/host-guard.spec.ts` sends real HTTP with Node's `http` (a page cannot choose its `Host`
or `Sec-Fetch-*`) and checks that neither e2e server accepts a connection on a non-loopback IPv4
address. To check a running server by hand:

```bash
curl -H 'Host: evil.example' http://127.0.0.1:3141/api/sessions        # must print 403
curl -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3141/_next/image?url=%2Fapi%2Fsessions&w=640&q=75'   # must print 404
```

## Dashboard data

`GET /api/dashboard` joins `config/accounts.json` with the session summaries through the pure
`src/sync/dashboard-view.ts` (`buildDashboardAccounts`, with an injected clock, Jest-tested).

- The accounts file is read by `web/src/lib/accounts-config.ts`, with the same `getProjectRoot`
  as the session store. A missing `accounts.json` is an empty config with status `missing`. A file
  the shared validator refuses (unreadable, EACCES and EIO included; not JSON; against its schema)
  is an empty config with status `invalid` and the reason, which the dashboard shows, and is never
  read in part (DECISIONS #122). Neither is ever the example seed. Only an unresolvable project
  root (`getProjectRoot` throws) is one logged 500.
- An unparseable session date reads "never" and marks the account `stale`, never "NaN days ago"
  under `fresh`.
- Provider visuals for the dashboard and sync screens come from
  `web/src/components/shared/provider-tile.tsx` (`PROVIDERS`/`MonoTile`, a normalised
  `ProviderKey` and label). This is deliberately separate from `src/sync/session-card-view.ts`'s
  `providerTile(rawProvider)`, which takes raw provider strings for the session cards.
- The route also returns `plan: SyncPlanItem[]`, built by the pure, Jest-tested
  `src/sync/sync-plan.ts` (`buildSyncPlan`). Each account's counts come from its waiting session
  (`waitingSession`: the latest session, if it is not done), the same one the dashboard and
  `/review` use (DECISIONS #72).
- It adds `configStatus`, `configReason` and `configFiles`; see
  [Configuration errors](#configuration-errors).

## The sync screen and its runner

The `/sync` screen renders `web/src/components/dashboard/sync-progress.tsx`, driven by a pluggable
`SyncRunner` seam (`web/src/lib/sync-runner.ts`). Two runners share the interface, so the screen
does not know which one it has:

- `createSimulatedRunner`: a timer. `next dev` uses it unless `NEXT_PUBLIC_REAL_SYNC=1`.
- `createRealSyncRunner`: the real pipeline below, used when `NEXT_PUBLIC_REAL_SYNC=1` (production
  builds default to it; the variable is inlined at build time).

**A failed account** (DECISIONS #180) shows its message, a "What to do" line, the error code and
the job's id with a copy button, and its Retry or Refresh token. The code is `accountFailureCode`'s
(`src/sync/failure-code.ts`), the same one `job.account_failed` logs. A failure of the whole run
says this once, in its banner.

**The runner's failure contract.** `SyncRunnerHandlers.onError` is required and fires instead of
`onDone`, after an `onProgress` that paints every account as `error`, when:

- the start POST fails or is refused;
- the server does not respond;
- `POLL_FAILURE_LIMIT` (5) consecutive status polls fail. Failures are counted per settled
  response and reset on success, so a slow `next dev` compile costs nothing. A poll that resolves
  after `cancel()` emits nothing.

`/sync` then renders "Failed / Sync failed", an alert ("Nothing was imported." and the message)
and "Back to dashboard" (`onComplete([])`), never "Sync complete / Review N" over a job that
never ran. A 409 carrying a `jobId` is not a failure: the runner attaches to that running job
(see [One job at a time](#one-job-at-a-time)).

**Retry a failed account** (DECISIONS #154). Once the job is over (`onDone`, no `onError`, no
`jobError`), each failed row whose error type `offersManualRetry` accepts shows a "Retry" button,
and with two or more, "Retry failed (N)" sits beside the main button. A retry runs through the same
path as the OneZero "Sync again" (`rerunRows`): a new job for those accounts alone, whose snapshots
fold back into their rows while the others keep their last result. `blocked`, `config` and
`tokenExpired` get no Retry; nothing retries on its own. Nor does `stale`, a retry whose partly
synced session was finished or superseded: its row drops the old dates and counts and links to
the review.

**Balance checks** (DECISIONS #155). The dashboard shows each account's balance chip from
`GET /api/reconcile` (`loadReconcile`) and a "Check balances" button that starts a job of
`kind: 'check'` through `POST /api/reconcile/check`. `/sync?kind=check` follows it with the same
runner and screen as a sync. A balance read by a check or by a sync (DECISIONS #178) is reused for
a day (`isCheckFresh`, DECISIONS #168): `planBalanceCheck` (`web/src/lib/balance-check-plan.ts`)
splits the accounts, so the button reads "Check balances (N)" and covers only those with no current
balance, beside "Check all again"; with none due it reads "Check again", and a line says when the
oldest was read. An account whose rows wait for review, or one YNAB could not be read for, is in
neither group: "Check again (N)" then covers the others, and with no account left the button is
disabled and the line under it says why. The button is also disabled until `GET /api/reconcile` has
answered. The job answers on `GET /api/sync/status`, a 409 carries the running
job's `kind` and the screen attaches as that kind, and it has no "Review N" step. A chip links to
`/reconcile/[accountId]`, which reads `GET /api/reconcile?accountId=…` for its own account alone, on
load and after each change, and drops an answer that is not its latest read's: the state, the
difference and both balances through `money-format.ts`, and the row differences (at the source and
not in YNAB, cleared in YNAB and not at the source, pending at the source, completed at the source
and uncleared in YNAB, and a count of transfers not checked, which a card checked by its bill leaves
out: its bill rules count the card's payments). A card checked by its bill also shows the bills compared and how many rows stay
cleared on a later bill, are reconciled on a later bill (`laterBillReconciled`; the view sends
counts, never the row ids a reconcile would lock) and are card payments toward a later bill not
cleared in YNAB (decision 0163; the payments this bill waits for are listed to clear instead). Its "Check again" starts a check of that account alone. While the account's last
sync has rows waiting for review, no check is offered, a notice with a link to the review stands in
place of the comparison, and a balance under a day old reads "Import its rows first" on the chip (a
`reconciled` account keeps its own chip and its figures, with the notice above them). A balance a sync saved that YNAB could not be read for reads "Not
compared yet" and asks for a reload. The page says "Read by the sync on …" for a sync's check, and,
for a card whose sync started later than a check would (`shortWindow`), that a difference may come
from the bill before (DECISIONS #178). When a later sync saved no balance (`laterSync`), it says
beside a match or a difference that the later sync's rows are not in this balance, if a check may
be offered. A matching account has Reconcile (a confirm dialog, then
`POST /api/reconcile/[accountId]`; a card checked by its bill confirms "Reconcile {n} rows up to
the {d MMM} bill? They lock in YNAB.", n being `reconcileCount` plus the payments to clear; the
request sends n and the bill's date, and a refusal from the server is shown as it comes,
DECISIONS #177). The dialog shows and sends a snapshot taken at the click that opened it: a
refetch neither changes, closes nor reopens it, and the server refuses what moved. After a 409 or
a 502 the view is read again and the error stays on screen. A card is Reconciled to its recorded
bill only while its check, once compared again, agrees with that bill; otherwise the page shows
the check's own state. When the check was not compared again (over a day old, or YNAB could not be
read) and disagrees with the recorded bill, one sentence stands in place of the figures, the bills
compared and the row lists (`agreesWithBill`, DECISIONS #177). It asks for a new check, or for a
reload when YNAB could not be read (`readFailed`, whoever saved the check). While rows wait for
review it asks for neither: it says only that the figures are from before the reconcile, and the
notice above it says to finish the review. On an
account that is not reconciled, a listed row with a YNAB id has Mark uncleared or Mark cleared (`…/cleared`). A card also lists "Card
payments to clear", its payments still `uncleared` in YNAB, each with Mark cleared; they are
listed when the chosen bill does not match too, and the bill matches once they count (decision
0164). The view compares a fresh check with YNAB as it is now: a card's always, its bill
included, one a sync saved always, and a check job's of a bank or Max account when its lists name
rows or the cleared balance moved (DECISIONS #161, #177, #178), so an imported or changed row drops off after the refetch; the rows
changed during a visit are also kept in component state, and a note shows only while a changed
row or payment is still listed (the check could not be compared again). The dashboard's "Reconcile all
matching" posts each matching account with no differing row and no payment to clear in turn, a
bill card listed as "{account}: the {d MMM} bill, {n} rows" and sent with that row count and bill
date, all from a snapshot of the plan taken when its dialog opened (DECISIONS #157, #177). A broken accounts file is a 409 whose message the dashboard shows.

**Per-account Sync** derives its plan item through the pure `planItemFor(plan, accounts, id)`
(`src/sync/sync-plan.ts`), so `/sync` is never launched with an empty plan, which would bounce
home silently. While a job runs, a launch from the dashboard shows that job instead of starting
one, and the dashboard reads everything again when it ends.

## The real sync pipeline

The Sync button runs a real per-account fetch behind the `SyncRunner` seam when
`NEXT_PUBLIC_REAL_SYNC=1`.

### Spawning the worker

`POST /api/sync` resolves account ids → mappings, then spawns `scripts/sync-cli.ts`, a detached
`node --import <tsx loader>` process (`workerCommand`, `src/sync/worker-command.ts`). It is never
the `tsx` CLI: that CLI's signal relay re-sends a cancel's SIGTERM after 30 ms, SIGKILLs a late
worker after 60 ms (exit 143), and hides the server from the worker's ppid poll (DECISIONS #81).
The worker is the only place `ScraperClient` runs, and the only place a sync runs Puppeteer.

`tsx` is a root dependency, never a devDependency: `npm run app`, `npm run demo` and the spawned
worker run under its loader, and `src/ci/runtime-dependencies.test.ts` fails when a package the
running app loads is only a devDependency.

### Job state and polling

The worker emits NDJSON `SyncEvent`s. The route folds them into a `JobState` held on
`globalThis` (`web/src/lib/sync-jobs.ts`, a Map shared across the `next dev` route bundles).

- The client polls `GET /api/sync/status`, which `redact()`s every account message on the way
  out: the last line behind the worker's `makeEmitter`.
- `commit()` is the one state writer and stamps `terminalAt`.
- `pruneJobs` drops entries terminal for `JOB_TTL_MS` (10 min), on the next start. It never drops
  a running one, or any entry whose child is still alive.
- **Pause countdowns.** The server stamps a `waiting` event's `waitUntil` from the time it read
  the line, passed to `applyEvent` as `{ receivedAt }`; the reducer never reads a clock
  (DECISIONS #105).

### Cancel

The client cancels through `POST /api/sync/cancel`: a SIGTERM to the worker's process group, then
a SIGKILL after 5 s (`KILL_GRACE_MS`). It does so only on the **"Cancel sync"** button, and only
while the job is not terminal. Stopping the app ends the job too.

- Puppeteer runs Chromium in a process group of its own and closes it from the worker's SIGTERM
  and exit handlers.
- A SIGKILLed or crashed worker's Chromium exits on EOF of its `--remote-debugging-pipe`
  (DECISIONS #85).
- The server SIGKILLs the group of a Chromium the worker never reported as exited (DECISIONS #84),
  then removes the worker's private `PUPPETEER_TMP_DIR` with any profile a killed browser left
  (DECISIONS #86).

**The "Cancel sync" button (DECISIONS #52).** While the job runs, `/sync` shows "Cancel sync". It
opens an `AlertDialog` ("Stop this sync?" · Keep syncing / Stop sync), which closes by itself if
the job ends meanwhile. Stop sync calls the runner's cancel with `{ evenBeforeStart: true }`; the
page clears the journey store and `router.replace('/')`s at once. The runner's cancel returns how it
ended, and the toast waits for that: "Sync cancelled", "The sync was already over", or "The sync may
still be running" when the server did not confirm it (DECISIONS #172). Accounts that
finished before the cancel keep their `pending_review` sessions on the dashboard.

- If the click beats the start POST, the runner remembers it and POSTs the cancel once the job
  id (or a 409 attach id) arrives.
- The effect cleanup's plain `cancel()` sends nothing, ever: it only stops polling.
- The cancel function is idempotent, so the unmount after Stop sync sends no second POST; every
  call gives the first one's outcome.

**Leaving does not cancel** (DECISIONS #1089): navigating away, closing the tab or reloading leaves
the job running (`web/e2e/sync-cancel.realsync.spec.ts`).

- The journey store keeps the job's id, so a return to `/sync` attaches to it
  (`start(plan, handlers, { jobId })`: polls only, no start POST) and shows a finished job as
  finished. If the server no longer knows the job, the screen goes home.
- A page that did not launch the job (a reload, another tab) reads `GET /api/sync/current`:
  `/sync` builds its rows from the job's accounts (`planFromJob`).
- `RunningSyncBar`, in the root layout, asks that route every 3 s and shows "A sync is running"
  (or a balance check) with "View progress" on every page but `/sync`.
- A launch while a job runs (the dashboard, or a reconcile page's check) starts nothing and shows
  that job instead (`useShowRunning`).

### One job at a time

`startSyncJob` reserves the slot synchronously, before its first `await`, throws
`SyncAlreadyRunningError(jobId)` while a job is `running`, and releases the reservation if
resolution throws. A check-then-register across `await loadSyncAccounts()` would let two racing
requests both start a job. `POST /api/sync` renders the error as 409 `{ error, jobId }` and the
runner attaches to that job, so a double-click, a Strict-Mode remount or a second tab follows the
one job instead of putting two scrapers on the same bank.

`web/next.config.ts` still turns Strict Mode off when `NEXT_PUBLIC_REAL_SYNC=1`
(`reactStrictMode`), until the attach is re-verified deliberately.

### Job lifecycle

- `cancelJob` is status-guarded: an unknown or terminal job returns `false` and touches nothing
  (no `SIGTERM` to a stale, possibly recycled pid, no re-armed 5 s `SIGKILL` timer). A real cancel
  folds a synthetic `cancelled` event through `applyEvent`. A late line the dying child still
  flushes keeps updating its account; only `status` is pinned.
- A one-time `process.on('exit', killRunningJobs)` SIGTERMs the process group of every entry with
  a live child, whatever its status, and reaps that worker's children, on a clean shutdown. It is
  best-effort: a signal-killed parent never runs it, and the worker-side ppid poll is the real
  cover.
- The child's stdin has an `'error'` listener: an EPIPE from a worker that died before reading its
  JobSpec would otherwise be an uncaught exception in the Next server.
- **Reaping the worker's children (DECISIONS #84).** `markClosed` kills the process group of each
  child the worker still reports running, before a waiting start can spawn. A pid that
  `isReapableChildPid` rejects is never stored or signalled: a group kill of a bad pid can become
  `kill(-1)`, which reaches every process the user owns.

### Worker-side guards

`installWorkerGuards` lives in the pure `src/sync/worker-lifecycle.ts`, deps-injected so tests use
a fake process.

- SIGINT and SIGTERM both cancel (idempotent).
- `sleep()` is cancel-aware, and `runSyncJob` re-checks `isCancelled()` after the stagger sleep.
- A `CANCEL_GRACE_MS` (1.5 s) timer emits `cancelled` for the in-flight account (tracked from
  `phase`/`account-done`/`account-error` through the guards' wrapped `emit`) and exits 130 unless
  `finished()`. It is the only way to end an in-flight scrape: `ScraperClient` has no abort.
- `unhandledRejection`, `uncaughtException` and a stdout `error` (EPIPE) → one
  redacted stderr line and exit 1, never stdout. The line is a log record with the stack and the
  causes (`worker.crashed`, DECISIONS #173). The exit waits for that line's
  flush callback, or `DIE_FLUSH_MS` (500 ms), whichever comes first: the worker's stderr is a
  pipe, a pipe write is asynchronous on macOS and Linux, and `process.exit` drops pending
  stdio, so exiting right after the write could lose the one line that says why.
- The parent pid is polled every `PPID_POLL_MS` (2 s), and a change cancels. This is what covers
  a signal-killed server; it works because the worker's parent is the server, not a `tsx`
  supervisor (DECISIONS #81), and `worker-spawn.test.ts`'s stand-in-server test pins it.

**Timers declare whether they hold the process open:** `schedule(cb, ms, { keepAlive })`. The
stagger sleep and the grace exit are ref'd; only the ppid poll is unref'd. Nothing else holds
Node's loop during an idle wait, so an unref'd stagger sleep would let a real spawned worker exit
with code 0 in the middle of its wait, which no in-process test can see. `nodeSchedule` is
exported and pinned through `Timeout.hasRef()`.

**A finished run never waits for the loop to drain.** It ends through `exitWhenFlushed` once
stdout and stderr have flushed, because the scraper library leaves timers armed (up to 120 s after
a Hapoalim sign-in; DECISIONS #132, [sync-logic.md](sync-logic.md#how-a-sync-worker-ends)).

### Pipeline building blocks

Each is pure and Jest-tested in `src/sync/`:

- `src/sync/sync-windows.ts`: `splitDateRange`, and `maxMonthsForProvider` beside it (isracard
  and amex 3, hapoalim 6, oneZero 12, else 4). `startSyncJob` puts each account's cap in its job
  spec as `maxMonths`.
- `run-account-sync.ts`: the injectable per-account routine. It is error-isolated for the whole
  routine: any failure from fetch through the session write emits `account-error` and returns.
  `runSyncJob` adds a last-resort catch so the remaining accounts still run and `all-done` always
  fires. Rows repeated across fetch windows are deduped by `identifier|date|amount`; id-less rows
  never are. Its `classifyError` maps a YNAB timeout or 429 to `network` or `blocked`.
- `sync-events.ts`: the wire contract.
- `job-state.ts`: the reducer. `cancelled` folds every non-terminal account to `error`
  ("Cancelled before this account finished") instead of leaving it spinning. An `account-error`
  without an `errorType` keeps its message, as type `unknown`.
- `redact.ts`: scrubs `op://` references and tokens.
- `ynab-map.ts`.
- `sync-cli-core.ts`: the worker's testable core (ports, `parseJobSpec`/`prepareJobSpec`,
  `runSyncJob`). `scripts/sync-cli.ts` is its thin shell.

**The provider lists agree.** `src/sync/provider-registry-agreement.test.ts` pins
`maxMonthsForProvider` within the Isracard-safe ceiling of 6 for every registry provider except
oneZero (12), and pins `accounts.schema.json`'s enum, `HEADLESS ∪ INTERACTIVE` and the dashboard
keys each equal to `SYNC_PROVIDERS` (`src/sync/sync-providers.ts`, a subset of
`CREDENTIAL_FIELDS`; Amex has its own tile, DECISIONS #147). It is the cross-workspace half of
the israeli-banks `provider-registry.test.ts` agreement suite: `src/` compiles with `rootDir: ..`
and imports the MCP registry directly, and the reverse is walled off.

**Provider rules.** The worker classifies rows through the pure, config-driven
`src/sync/provider-rules.ts`; see
[Provider rules](setup-and-integrations.md#provider-rules).

### Interactive providers

`HEADLESS_PROVIDERS` (max, visaCal, oneZero) and `INTERACTIVE_PROVIDERS` (hapoalim, isracard,
amex) both live in `src/sync/sync-events.ts`, not the script.

- Interactive providers run in the app. The spawned worker builds a second `ScraperClient`
  (`showBrowser: true`, a 10-minute timeout, `INTERACTIVE_TIMEOUT_MS`), lazily and only when the
  job contains an interactive provider, and opens a visible Chromium for the sign-in (and
  Hapoalim's SMS) step. The detached child shares the macOS GUI session.
- Interactive accounts are ordered first (`orderAccountsForSync`): the person is present at click
  time, and the worker starts its per-bank lanes in the order their first account appears
  (DECISIONS #102).
- Hapoalim's accounts carry `maxMonths: 6`: fewer windows, fewer visible sign-ins.
- `/sync` shows a banner while an interactive account is in connect or fetch.
- The first in-app Hapoalim run is the device registration. `scripts/fetch-hapoalim.ts` remains
  as a fallback.

### Sign-in errors and the OneZero token refresh

`classifyScraperError` (`src/sync/sync-events.ts`) is provider-aware and runs an ordered rule
list:

1. The OneZero client certificate not set up, or Chrome not installed → `config` (the app's own
   setup text; DECISIONS #122).
2. A OneZero token failure, with a case-insensitive provider check → `tokenExpired`.
3. A Cal dashboard that never loaded after an accepted sign-in (`isCalDashboardNotLoaded`) →
   `network`.
4. A stalled login (`waiting for redirect from …`: the post-login redirect never came) → `auth`.
5. A timeout → `network`.
6. Anchored block patterns (`429`, `Block Automation`, `too many requests`, so a browser's
   "Blocked a frame" is not a bank block), an HTML page where JSON was expected
   (`NON_JSON_RESPONSE`, a bot wall) or a refused login page → `blocked`.
7. The explicit password error types → `auth`.
8. Network failures → `network`.
9. A bare `password` in the message → `auth`; anything else is `unknown`.

`describeScraperError` (same module) is the one owner of type and user-facing message. Sign-in
failures read "Sign-in failed — …" and name the `"<itemName>"` entry in the 1Password credentials
note, keeping the raw library text in parentheses. A wrong Max password, for one, shows only
`waiting for redirect from https://www.max.co.il/login…`, because Max shows no error popup the
library recognises. `ScraperClient` maps the library's SCREAMING_CASE `INVALID_PASSWORD`,
`CHANGE_PASSWORD` and `TIMEOUT` to its declared `ScraperErrorType` at the boundary, so the
camelCase compares match.

**The OneZero token refresh.** An expired or invalid `otpLongTermToken` classifies as the
`tokenExpired` `SyncErrorType`, threaded to the client through `AccountStatus.errorType`. `/sync`
then shows a "Refresh token" button that opens `token-refresh-dialog.tsx` →
`POST /api/onezero/otp/request` and `verify` (CALL_OTP). The server-side flow registry is
`web/src/lib/onezero-otp-flows.ts`: a 5-minute TTL, a single pending flow, a 30 s request
throttle (each request places a real phone call) and a 5-attempt verify cap. The fresh token is
written back through `updateBankField`.

The phone is store-first, with a one-time client capture persisted only after a successful verify.
When the stored number is used, the request answers `phoneHint` (its last four digits, never the
whole number), and the code prompt says "at the number ending NNNN" (DECISIONS #89).

These server- and CLI-only `src/sync` modules need a `next.config.ts` `.js→.ts` alias only if a
webpack-bundled web module imports them; none does.

### Months to sync

The dashboard hero has a shadcn `Select` (`aria-label="Months to sync"`): 1–12 months, default 1.
A lookback above a provider's per-request cap is windowed by `maxMonthsForProvider` and
`splitDateRange`, so 12 months is 2 Hapoalim sign-ins or 4 Isracard requests.

- The value lives in the journey store as `syncMonths`: sticky for the session, not reset by
  `clearSync`.
- `setSyncPlan` snapshots it as `launchMonths` when the sync is launched. `/sync` reads that
  snapshot, and the real runner sends it in the `POST /api/sync` body, so a later dropdown change
  never retargets an in-flight run.
- The route validates it with the pure `parseSyncMonths` in the client-safe
  `web/src/lib/sync-months.ts`, the single source of the 1–12 range, shared with the dropdown's
  `MONTHS_OPTIONS`. Undefined means the server default; a non-integer or a value outside 1–12 is
  a 400.
- It applies to both Sync all and per-account sync; the simulated runner ignores it.

**Sync all above 1 month asks first (DECISIONS #53).** An `AlertDialog` in `dashboard.tsx` names
the window (`monthsLabel`) and the account count, and only its "Sync N months" button calls
`onSyncAll`. One month and the per-account sync stay one click.

## Configuration errors

`config` is a `SyncErrorType` set only by the app's own producers, never by
`classifyScraperError` from a bank's text (DECISIONS #122). The producers:

- `startSyncJob`: a missing or invalid `config/accounts.json`, a start none of whose ids is in it,
  and each requested id the file lacks while others sync. Such an account fails in the job with no
  name or provider (`AccountProgress.name` and `provider` are optional).
- `pickAccount`'s refusals.
- An unresolved provider-rule target (that provider's accounts only).
- A provider the worker cannot sign in to.
- A rules file the worker cannot use.
- The OneZero client certificate setup error (`ONEZERO_CLIENT_CERT_NOT_SET_UP`, the app's own
  text). `classifyScraperError` matches it first, before any rule reads the path inside it, and
  `startSyncJob` checks the file before it takes a single-use token.
- Puppeteer's Chrome not installed (`isChromeNotInstalled`, Puppeteer's own text, which carries
  the cache path), shown as `CHROME_NOT_INSTALLED_MESSAGE`, the one command that fixes it.

**A failure of the whole job** before any account ran is a `job-error` event (`jobErrorEvent`).
The reducer sets `JobState.error`, folds the same error into every unfinished account and keeps
the job's first verdict: a repeat, a late line or a cancel changes nothing, and it reads no clock.
A job that failed before it spawned (config, or credentials not loaded, as `auth`) carries no
accounts. `mapJobStateToSnapshot` paints every planned row the job does not carry from
`job.error` and sets `snapshot.jobError`, and `/api/sync/status` redacts it like the per-account
errors.

**On `/sync`.** A configuration panel (role `alert`, warning colours) shows the job's error once,
or each account's config error grouped by message with the account names. Rows show a short
"Configuration error" chip and, under it, the full text. There is no retry or refresh
affordance for it. A non-config job error (credentials) gets its own "Nothing was synced." banner.

**On the dashboard.** `GET /api/dashboard` adds `configStatus` (`ok`/`missing`/`invalid`),
`configReason` and `configFiles`: every live file's `ConfigFileReport`, accounts from
`loadAccountsConfig` and the rest from `web/src/lib/config-status.ts`, judged as the worker judges
them.

- With no mapped accounts the dashboard shows Setup, also available below mapped accounts.
  It keeps the sessions link and the reason and fix for an invalid accounts file. A failed
  startup credential read also offers Setup while the rest of the app stays behind the gate.
  `GET /api/setup` runs the doctor's `--no-op` checks, with one Chrome launch at a time that counts
  for a minute when it worked (`setup-chrome.ts`, DECISIONS #1075). Only the Check 1Password button sends
  `X-Check-1Password: 1`, which runs that check alone. Before the click, Setup explains that the
  CLI reads each login item in full to check field names. The doctor discards field values during
  parsing. The 1Password result keeps vault, login, item and field names off the page. A problem in
  a configuration file is named by its place in the file, as in the invalid-file notice.
- A populated dashboard shows `ConfigNotice` (`web/src/components/dashboard/config-notice.tsx`)
  only when a file is invalid or has warnings, naming only those files. It is dismissible per
  browser (`localStorage`, keyed by the set of problems, so a new problem shows again). A missing
  optional file never raises it.
- Every file's state sits in the collapsed `ConfigFilesDisclosure` ("Configuration files") under
  the accounts, in the `Dashboard`'s `footer` slot.

No message ever repeats a value from a config file.

## Multi-account review

`/review` aggregates several sync sessions into one table through the pure
`src/sync/review-merge.ts`: `mergeTransactions`, `getMergedView`, `accountSummaries`, and the
`tabPredicate`, `searchMatcher` and `compareRows` it shares with the single-session
`getFilteredTransactions`.

Both review screens search the displayed bank amount (an unsigned number finds either sign),
filter by inclusive bank dates and category id (including No category), and can group both row
types by payee. Each tab keeps search, filters and sort in session storage per review (on
`/review`, per set of requested accounts). Selection actions intersect checked rows with the
current view at click time. Approve All and Approve high-confidence use the visible selection,
judged over the whole table, when present and otherwise the visible rows. A narrowed sweep sends
`rowIds` so the bulk route applies its own approval checks within that scope.

**Rows are keyed by `gid`.** rowIds (`new-1`) are session-local, not globally unique, so the
multi-account path keys everything by `gid = ${sessionId}::${rowId}` (an optional `gid?` prop on
the shared rows; the single-session view omits it).

**The store.** The Zustand store (`web/src/stores/session-store.ts`) has a parallel, additive
slice (`activeSessions`, `reviewScope`, `accountFilter`, `fetchSessionsForReview`,
`getMergedTransactions` and the review bulk variants) beside the single-session `activeSession`.

**Bulk actions** group by `__sessionId` and fire one call per session, because category ids are
session-scoped. Every bulk action goes through one `runBulk`:

- A non-2xx or a rejected fetch reverts only the rows that call flipped, to the status each had,
  against live state through `set((state) => …)`. A whole-store snapshot restore would clobber a
  sibling session's succeeded PATCH and any single-row edit that landed mid-flight (DECISIONS #37).
- It reports in the `notification` strip through a timed `notify` (`FAILURE_NOTICE_MS`, 8 s; the
  4 s summary timer clears only the text it set). A failed single-row `updateTransaction` reports
  the same way.
- Never through `error`: on `/session/[id]` a truthy `error` is the full-page "Failed to load
  session", and `/review` never reads it.
- Both tables render the strip whenever `notification` is set, selection or not. A guard on an
  empty selection would hide a failure from `approveHighConfidenceReview` (which never touches
  the selection) or from a single-row edit made with other rows checked.
- The six bulk actions are `async` and resolve once every PATCH settled.

After the server saves an approval or Ignore, the toast and Cmd/Ctrl+Z undo the last confirmed
action. Each changed row carries its previous status and the row as the action left it. Undo
checks the live row before sending the status PATCH and the server checks the same snapshot
under the session lock (`undoIfUnchanged`). A later edit, including a memo change, skips that row.
A row the server refuses with a 409 (changed in another tab, say) is counted as skipped, and its
session is reloaded once every write has settled.

**Set category.** The bulk bar's "Set category" (`bulk-category-button.tsx`) opens the row
`CategoryPicker` (through its `trigger` prop) with the first selected row's session categories and
the selection's most restrictive amount, so one outflow greys out income-only categories. It is
not a `runBulk` action: `bulkSetCategorySelected` / `bulkSetCategorySelectedReview` write each row
through `updateTransaction`, which reverts and reports a refused row on its own. The selection is
kept, and a toast counts what was set and skipped, with Undo (DECISIONS #152).

**Rendering.** The merged view is computed once in `/review` and passed to
`AggregatedTransactionTable` as the `newTransactions`/`pendingUpdates` props. Each row subscribes
to `selectedRows.has(key)`, so a checkbox toggle re-renders one row; `transaction-table.tsx`'s
whole-Set subscription is deliberate (the header checkbox and the count).

**Cross-account import** loops `POST /api/sessions/[id]/import` sequentially: a 409 is an
already-imported skip, and each account's partial failure is reported. The dialog takes
`sessionId` XOR `sessionIds[]`.

## Review rows

### Category chips

Both review row components render `StatusBadge` through the pure
`categoryChip(categoryId, categorySuggestion)` (`src/sync/review-table-view.ts`), from live row
state:

- no category → "Needs category";
- a category matching the suggestion → the suggestion's chip (History, Rule or Same payee) with
  its reason as a tooltip;
- any other category (picked with no suggestion, or overriding one) → a neutral "Manual".

Never render the chip from `categorySuggestion.source` alone: a hand-categorised row would say
"Needs category" forever, and an overridden row would keep a stale "History" chip.

**Legacy "AI" chip.** Older session files may carry AI-era `categorySuggestion.source` values
(`business_name`, `provider_category`, `web_search`, `fuzzy_match`), which still render as an
"AI" chip. It is display-only: nothing generates these sources any more, and
`src/sync/review-table-view.ts` keeps them on purpose so old sessions stay renderable.

### Agent proposals

A category an agent proposed through the review MCP server carries `source: 'agent'` and shows a
neutral "Agent" chip the same way. The payee and memo cells show the same chip
(`AgentProposalChip`) while `agentOwnsPayee`/`agentOwnsMemo` say the live value is still the
agent's (DECISIONS #131).

**An agent-touched row is never trusted unseen.** `isTrustedSuggestion`
(`src/sync/agent-proposal.ts`) is the one high-confidence rule. "Approve high-confidence"
(`isAutoApprovable`), the "Needs review" tab and its count (`tabPredicate`, also in
`filter-bar.tsx`) all read it, and `src/ci/trusted-suggestion-rule.test.ts` fails on a `'high'`
comparison elsewhere.

**Stale tab.** An approval sends the row's `agentRevision` as the screen rendered it
(`updateTransaction`; `agentRevisions` on an approving bulk call, only when the screen holds
any). The server's 409 `STALE_ROW_MESSAGE` makes the store reload that session (`reloadLoaded`).
`/review` and `/session/[id]` call `refreshLoadedSessions` on window focus (`useRefreshOnFocus`);
it skips while a row or bulk write is in flight (`writesInFlight`) and keeps the filter, sort,
search and selection.

### Category propagation

`handleToggleApprove` on both review screens, and each row's `onCategoryPicked` (run once a pick
from the row's category picker is saved), fill the row's category into the other rows for the
same expense; see
[Category propagation](sync-logic.md#category-propagation). The two screens differ only in how
they address a row in the DOM (`rowId` or `gid`), which is the `keyOf` argument to
`useCategoryPropagation`.

### Review shortcuts and the single-session view

On both review screens, `useKeyboardNav` moves focus with j/k or the arrow keys. The highlight belongs
to a row, not to a place in the list: it goes along when an edit re-sorts the table, and it follows
the focus that an editor gives back to its row. Pressing
`?` or activating the toolbar’s `?` button opens the shortcut list. Escape returns focus
to the control or row that opened it.

The page passes an `editorRequest` through the table to `TransactionRow` and `PendingUpdateRow`.
`web/src/hooks/use-row-editor-request.ts` consumes the request on the matching row and checks
whether it allows the edit. Enter opens category search, or the split editor for an existing
editable split. The other requests edit the payee (`e`), memo (`m`), transfer account (`t`) or
split (`s`). Choosing a category or pressing Escape in the picker returns focus to the row.
Clicking another field leaves focus there.

The single-session screen and `TransactionTable` memoise
`getSessionView(activeSession, { filter, sort, search })` (`src/sync/review-merge.ts`, the same
steps as `getMergedView`) on those four inputs. The store's `getFilteredTransactions` is the same
function on the store's state.

### The memo field

One `MemoInput` (`web/src/components/review/memo-input.tsx`) serves both rows. It keeps a draft
while typing and commits on blur: trimmed, null for empty, and only when different from the
current prop. It resyncs from `memo` whenever the store's value changes, unless the draft has
been edited and not yet committed; focus alone is not an edit. The only producer of `row.memo` is
the field's own commit, so the live case is a failed PATCH's revert: the field shows the saved
value again and the notification says why.

### Finished sessions open read-only

`rowIsReadOnly(reviewStatus, sessionDone)` (`src/sync/review-table-view.ts`) is the one rule
(DECISIONS #134). Every row of a finished review, and an imported row in any review, shows its
fields as text and has no Approve or Ignore (the actions cell shows `readOnlyRowLabel`), no
checkbox and no split editor, in both `TransactionRow` and `PendingUpdateRow`.

- `/session/[id]` passes `readOnly` (`isSessionDone`) to `ReviewHeader` ("Finished ·
  Imported/Closed" instead of Import and Finish review), to `FilterBar` (no Approve All) and to
  `TransactionTable` (no bulk toolbar, the header checkbox disabled). It renders no import or
  finish dialog, and its keyboard handlers skip read-only rows.
- `/review` skips imported rows the same way.
- Un-ignore stays on a finished session. The restore route and the store both apply
  `withRowUnIgnored` (`src/sync/review-merge.ts`), which in a finished session only drops the row
  from `ignoredRows` (`inReview: false` in the answer, and a notification that the next sync
  offers the row). `IgnoredRowsSection`'s `finished` prop changes the button title to match.

### Review notices

The import and close routes run each capture (aliases, reconciliations, ignores) through
`captureWithNotices` (`web/src/lib/store-notices.ts`), which never throws (DECISIONS #134):

- A capture that failed becomes one `capture-failed` `StoreNotice` per store.
- A copy `updateStoreFile` kept aside (its `onKept` listener, DECISIONS #69) becomes a
  `set-aside` or `before-drop` notice whose `keptPath` is relative to the project root. A path
  outside it is cut to its file name; it is never absolute, never file content, never error text.
- Both answers carry `storeNotices` only when non-empty.

The browser keeps them in the journey store (`reviewNotices`, deduplicated by `reviewNoticeKey`),
because an import from `/review` and a finished review navigate to the dashboard. The import
dialog adds each account's; `closeSessions` resolves with the closes', and the finish dialog and
the leftover close add them. `ReviewNotices` (`web/src/components/review/review-notices.tsx`, the
ConfigNotice style, role `alert`, one dismiss button) renders them on `/review`, `/session/[id]`
and the dashboard until dismissed; the words are in the pure `src/sync/review-notices.ts`. A full
reload drops them; the log keeps the failures.

### The import dialog and closing sessions

**Set-mode import dialog.** Leaving the success step by any route (the button or Escape;
outside-click is blocked by Radix `AlertDialog`) fires `onImported`, the close-the-loop that closes
leftover sessions and navigates home. It fires even when every session was already imported.

**`closeSessions` never throws.** It tries every session and resolves with `failed` (the session
id, the account name, and the server's text or why the request got no answer) beside the
`storeNotices`.

- `/review` still navigates home after a failed leftover close. The failure travels in the
  journey store as a `close-failed` review notice that the dashboard shows; the account still
  waits there, and Finish review in its review retries.
- The finish dialog instead stays open on a failure, naming the account when it closes several.

## Amount text

One module, `src/sync/money-format.ts`, makes every amount's text, from milliunits
(DECISIONS #136):

- `formatAmount(milli)` gives `{ magnitude, sign, text, tone }`. `text` is `−₪1,234.50`,
  `+₪120.00` or `₪0.00`, with U+2212 for an outflow; `tone` picks the cell colour.
- `formatShekels` gives the size alone (`₪412.36`): the split editor's "Split …", "Remaining …"
  and "Over by …".
- `formatAmountForInput` gives the amount box's editable `-1234.50` (an ASCII minus, no grouping,
  no shekel sign), and `parseAmountText` reads it back (it strips `₪`, commas and spaces, reads `-`
  and U+2212, and converts through `toMilliunits`).

It works in whole agorot with integer arithmetic, rounded half away from zero (`roundToAgora`,
also the box's blur rounding), so the digits and the sign always agree and no locale data is
involved. A site with currency units converts first (`toMilliunits(row.provider.amount)`), and a
total is summed in milliunits. It is byte-identical to the earlier per-site code for all 600,001
whole-agora amounts swept (every amount a bank or YNAB holds); only half-agora and sub-agora
values differ.

**Right-to-left pages.** The text holds digits, `,`, `.`, `₪` and the sign only, and every site
renders it in a `dir="ltr"` element.

**The guard.** `web/src/lib/amount-text-coverage.test.ts` reads every non-test `web/src` file
with the compiler API. It fails on `toFixed`, `toLocaleString`, `toPrecision` or
`Intl.NumberFormat`; a shekel sign in a string, template or JSX text (`₪`, `\u20aa`, `&#8362;`);
`fromMilliunits(`; or `/ 1000` on something named `amount` or `milli`. `ALLOWED` takes a file
with its reason.

## Shared sync code

The web app imports `src/sync/*` through tsconfig path aliases (`@sync/*`, `@ynab-client`) and
through webpack aliases in `web/next.config.ts` that remap ESM `.js` imports to `.ts` (webpack
only: Turbopack would ignore them, hence `--webpack`).

When a web-bundled module starts importing a new shared module under `src/sync/` (as with
`dashboard-view.ts`, `sync-plan.ts`, `review-merge.ts`, `category-propagation.ts`,
`onezero-otp.ts`, `category-rules.ts` or `calendar.ts`), add a matching alias in
`web/next.config.ts`, or the web build will not resolve it. Only `npm run build --workspace=web`
catches a missing one.

## Session files, locking and atomic writes

**Where sessions live.** The dev process runs from `web/` but reads and writes
`{projectRoot}/data/sessions`.

- Session ids look like `<YYYY-MM-DD>T<HH-MM-SS>_visaCal_7103`. They carry seconds, so a retry
  within a minute never overwrites the previous file. A non-ASCII account name falls back to the
  first 8 characters of the YNAB account id instead of an empty suffix.
- `web/src/lib/project-root.ts`'s `getProjectRoot` resolves the root: `YNAB_SYNC_PROJECT_ROOT`
  (verified; a relative value resolves against the cwd), else a walk up from the cwd to the
  directory that holds both `package.json` and `config/accounts.example.json`. It throws when
  nothing qualifies; every caller is request-time, so that is one logged 500 through
  `errorResponse`, never a silent "No accounts configured". Its `cwd`, `exists` and `env` deps
  are injectable for tests.

**`mutateSession(id, fn)` is the only way the web app changes an existing session**
(`web/src/lib/session-store.ts`). It holds the per-session lock across read → callback → write,
and the import route runs its whole body inside it, YNAB round-trips included. So a row PATCH
sent mid-import queues instead of being overwritten by the import's stale snapshot; an unlocked
`loadSession` followed by a locked write is exactly that lost-update race.
`web/src/scenarios/concurrent-edit.scenario.test.ts` (scenario J) reproduces it with a gated YNAB
call.

- `ctx.skipWrite()` covers no-op callbacks.
- The lock map lives on `globalThis`: `next dev` bundles each route separately, so a module-level
  Map would be one lock per route.
- `loadSession` is read-only. The sync worker writes brand-new session files directly through
  `writeSyncSession`.
- `listSyncSessions` (`src/sync/session-writer.ts`) skips an unreadable, malformed or
  newer-schema session file with one `session.file_skipped` record instead of failing the dashboard,
  `/sessions` and `/review`.

**On-disk JSON goes through `writeJsonAtomic`** (`src/sync/write-json-atomic.ts`): it writes a
per-call temp file, then `rename`s it. Sessions, the decisions ledger and the alias store all use
it. The write lock serialises writers but not readers, and a plain `writeFile` truncates first.
So a review-page GET overlapping a row PATCH could read an empty file and fail with "Failed to
fetch session", and the detached sync worker reading the alias store mid-rewrite would silently
get zero aliases. Never call `writeFile` on a JSON file directly:
`grep writeFile src/sync web/src/lib` should find no JSON writer.

**Session pruning (DECISIONS #125).** `pruneFinishedSessions` judges a file by its name,
re-evaluates it against the directory and removes it under its session lock.
`scheduleSessionPrune` is called only from `bootServer` and the import and close POST handlers.
It never removes the newest session of an account or its three newest finished ones, and the log
gives counts, never ids.

## Logs

Only the server configures the log file (`server-boot.ts`); the worker never opens it. Inside an
`'exit'` listener the server logs through `logEventAtExit`, because a queued
write never lands there. Every text is redacted at the queue and at the write, before any cut, and
its control characters are escaped (DECISIONS #125). The record, the events and the codes are in
[observability.md](observability.md) (DECISIONS #170).

## Scenario suite

`web/src/scenarios/` runs the real worker (`runSyncJob`) → a real session file on disk → the real
review, import, close and dashboard routes, end to end, in one Vitest file per scenario
(`*.scenario.test.ts`, `// @vitest-environment node`). No other test does this: every layer
elsewhere is unit-tested behind a `vi.mock` at its own seam.

Exactly two modules are mocked, through `vi.hoisted` holders in each test file:

- `@/lib/project-root` → a fresh `mkdtemp`'d temp root, one per `it`;
- `@/lib/ynab` → `FakeYnab`, an in-memory YNAB stand-in that models the real gotchas: an
  import_id survives a delete, a deleted row 404s on a single `GET`, and `updateTransaction`
  never touches `import_id`.

`ScraperPort` and `YnabPort` are injected fakes (`FakeScraper`, `FakeYnab`), not mocks. The
harness modules are in `web/src/scenarios/harness/` (`clock`, `seeds`, `fixtures`, `fake-ynab`,
`fake-scraper`, `scenario-root`, `run-sync`, `routes`, `loopback-app`), and
`harness.smoke.test.ts` pins the harness's own contract.

| Scenario file | What it covers |
|---|---|
| `fresh-sync-import` | (A) a fresh sync → categorise → bulk approve → import → a 409 on re-import |
| `pending-ledger` | (B) a pending match → the ledger → the re-offer escape hatch |
| `payee-alias` | (C) a learned alias applies on the next sync |
| `transfer-placeholder` | (D, I) a rule-marked transfer claims a pending placeholder with no amount check; a stale rule target fails the whole run loud |
| `close-reoffers` | (E) closing ignores the skipped row and offers the untriaged one again; un-ignore brings the skipped one back |
| `split` | (F) a split create, a pending split conversion validated against the YNAB amount, learned `splitShapes` |
| `partial-import` | (G, G2) two per-row import failures → fix → re-import without duplicates; an income-only category healed before it reaches YNAB |
| `dashboard` | (H) the dashboard through never → review → fresh → stale |
| `concurrent-edit` | (J) a row PATCH that lands during an import survives it |
| `recurring-import-id` | (K) a payment whose provider reference repeats is offered and created, with the earlier instance in YNAB under the legacy id; two rows of one fetch sharing a reference and a date |
| `schedule-merge` | (L) an import YNAB merged into a scheduled row 4 days away is `matched` on the next sync (`FakeYnab#mergeIntoScheduled`) |
| `fetch-order-id-claim` | a new charge listed before an already-imported one of the same amount is still offered, and the imported one is not |
| `agent-proposal` | an agent proposes through the review MCP server over loopback; a person still decides (DECISIONS #131) |
| `ambiguous-create-retry` | a batch create with no clear answer, then a retry, leaves exactly one copy of every row |
| `config-errors` | a broken `config/accounts.json` is named on both screens, and a sync fails as one job-level config error (DECISIONS #122) |
| `deleted-in-ynab` | a transaction deleted in YNAB no longer cycles new → duplicate → skipped on every sync |
| `demo` | the demo's whole flow on the real worker, sessions and routes (DECISIONS #129) |
| `ledger-durability` | a ledger the app cannot use survives a sync, a review and an import |
| `superseded-session` | the dashboard, the sync plan and `/review` agree on which session waits (DECISIONS #101) |
| `sync-failure-log` | a failed sync leaves a log that says why, with no credential value in it (DECISIONS #125) |

Run it alone with `cd web && npx vitest run src/scenarios` (under 5 s, no network, no timers). No
`next.config.ts` alias is needed: Vite resolves `src/sync`'s `.js` imports to `.ts` natively.
