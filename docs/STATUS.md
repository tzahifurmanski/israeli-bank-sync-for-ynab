# Status

What works today, what is known not to work, and what is planned. This page describes the
current code. It is not a history of changes: see [Changelog](#changelog) at the end.

## What works

### Sync

The app syncs six providers, and only these (`SYNC_PROVIDERS` in `src/sync/sync-providers.ts`). Each sync runs in a separate worker process that signs in with
the `israeli-bank-scrapers` library, pinned to one version and patched
([patches/README.md](patches/README.md)).

| Provider (`provider` key) | Sign-in | Months per request |
|---|---|---|
| Bank Hapoalim (`hapoalim`) | A visible browser window. The bank sends an SMS code the first time you sign in from a new device; you type it in that window. | 6 |
| Visa Cal (`visaCal`) | Headless browser. A rejected sign-in, or a site that never finishes loading after sign-in, is tried once more if the last sign-in with that login worked. | 4 |
| Isracard (`isracard`) | A visible browser window: the login page sits behind a Cloudflare check that may ask you to tick "verify you are human". | 3 |
| Max (`max`) | Headless browser. | 4 |
| OneZero (`oneZero`) | No browser: the bank's API. The first sign-in needs a code read out in a phone call. After that the app reuses a long-lived token. | 12 |
| Amex (`amex`) | A visible browser window, as for Isracard: Amex runs on Isracard's platform, shares its bank lane, its pause between sign-ins and its IP block, and has its own dashboard tile. Never run against a real account. | 3 |

- **Sync all** runs every bank at the same time, one lane per bank. Inside a lane, sign-ins are
  45 seconds apart, and cards that share one login are fetched with one sign-in.
- The lookback is 1 to 12 months. A longer lookback is split into the requests above, each its
  own sign-in. Sync all asks first when the lookback is over one month.
- The sync screen shows each account's progress, counts each pause down, and has a Cancel
  button. Failures get readable messages; an expired OneZero token gets a "Refresh token" button.
- A configuration problem is reported in the app: the dashboard raises a notice for a config
  file it cannot use (with the line or the path) and lists every file's state in a collapsed
  "Configuration files" list, and a sync that a config file stops names the file, what is
  wrong and what to change. No message repeats a value from the file.

### Matching and suggestions

- Each bank row is matched against the budget in a fixed order, strongest evidence first: the
  import id, the app's record of earlier reconciliations, date and amount, pending and scheduled
  transactions, and transfer placeholders. A row that matches nothing is offered as new. The
  tiers are in [reference/sync-logic.md](reference/sync-logic.md#transaction-matching).
- A category is suggested from a learned payee alias, then from the payee's history in YNAB
  (money in and money out kept apart), then from your category rules. With no evidence, a row
  gets no category. Provider rules mark transfers, card payments and rows to skip.
- `Inflow: Ready to Assign` is never suggested or imported on an expense. Hidden and deleted
  categories are never offered.

### Balance check

- "Check balances" on the dashboard signs in to the chosen accounts like a sync, reads each
  provider's balance and a short window of rows, and compares them with the same account in
  YNAB. An account is `matches` only when the provider's balance equals YNAB's cleared balance
  to the milliunit; otherwise it shows the difference, "No balance from provider", "Not checked"
  or a result older than a day. A result is
  reused for a day: the dashboard checks only the accounts without one, and "Check again" (there
  and on each account's page) reads the balance anew. A page per account lists the row differences.
- A sync saves each account's balance or bill too, from its own sign-in, so after an import the
  account can be compared and reconciled with no check. While the sync's rows wait for review, the
  account is not compared, and it shows "Import its rows first" unless it is still reconciled. A
  sync that gets no balance keeps the earlier one; when a sync had saved that one, the account's
  page says beside the comparison that the later sync's rows are not in it.
- A result under a day old is compared with YNAB again when shown, without a bank sign-in: a
  card checked by its bill and a balance a sync saved every time, a bank or Max account's own
  check when it lists rows or the cleared balance moved. If YNAB cannot be read, a balance a sync
  saved shows "Not compared yet".
- A check writes nothing to YNAB and creates no session. A bank account (Hapoalim, OneZero) is
  compared by its whole cleared balance. An Isracard, Amex or Visa Cal card is compared by its
  bill: the check takes the newest bill (the upcoming one, else the last charged) that equals
  YNAB's rows up to it, and the chip says which ("Matches the 10 Jan bill"). A bill with a
  foreign-currency part is skipped. A card payment made from the bank stays uncleared on the
  card's side, so it counts toward the bill and is listed under "Card payments to clear", where a
  person marks it cleared.
- **Known limits.** Max gives only credit used, so it keeps that basis and usually shows "Off by".
  A rare case of equal sums (an off-cycle debit and another transfer) can show a false "Off by",
  never a locked row. A sync fetches a card from its own start date, which may not reach the bill
  before this one, so the bill can show "Off by" until "Check again"; the account's page says so.
- On a matching, fresh check a person clicks Reconcile (or "Reconcile all matching" on the
  dashboard). For a bank account the app marks the account's `cleared` YNAB rows `reconciled`; for
  a card checked by its bill it compares the check with YNAB again and marks the rows up to that
  bill and the bill's payments, once those payments are cleared; it refuses when the bill is not
  the one the page showed or there are more rows than it said. Neither adds an adjustment row. On
  a mismatch a listed row can be marked uncleared, or a done row cleared. The app never changes a
  `reconciled` row and has no un-reconcile; that is done in YNAB.

### Review and import

- One review screen covers one account or many. On each row you can pick a category, rename the
  payee (the app learns the rename for later syncs), edit the memo, make the row a transfer to
  another account, or split it across categories.
- Approve or Ignore each row. An ignored row is never offered again until you Un-ignore it.
  Approving a row fills its category into the same merchant's uncategorized rows in the review,
  with an undo; those rows still wait for your approval.
- Import writes approved rows only: new transactions (cleared, unapproved in YNAB), updates to
  pending transactions (the bank's date and amount, your memo), transfers, and splits. A row
  with no category, transfer target or complete split cannot be approved.
- "Finish review" closes a review without importing. A finished review opens read-only, and an
  imported row is read-only in any review. Un-ignore in a finished review releases the row for
  the next sync.
- When an import or a finished review cannot record into the decisions ledger or the learned
  aliases, or has to set one of those files aside, the screen says so, names the kept copy, and
  keeps the notice until you dismiss it.

### Demo mode

- `npm run demo` runs the whole app on invented data: sync, review and import against a stand-in
  YNAB on this machine, with no bank, no budget and no 1Password. While it runs, a guard in its
  three processes refuses any connection off this machine.

### Credentials, security and the MCP servers

- Each login is read from its own 1Password item, in whatever vault `config/accounts.json` says.
  The app reads them all once at start (one 1Password prompt) and keeps them in memory. No route
  returns a credential, and the app's messages have secret values removed. A OneZero token refresh
  saves the new token to an item of the app's own. 1Password is the only credential store.
- `npm run doctor` says, before a first real sync, what one still needs on the machine (Node,
  the install and its patch, a Chrome that starts, the config files, the OneZero certificate,
  port 3141, the web build, and the 1Password CLI with each login in its vault), one line each
  with what to do. It never keeps, prints or logs a credential (it discards field values from
  `op item get` immediately, keeping only field IDs and labels) and never contacts a bank or YNAB.
- Diagnostics, from the server and from each sync, are kept in `data/logs/events.jsonl`, so a
  failed sync can be explained after its terminal is closed. An error the app catches is recorded
  or has its reason to be quiet in the code. `npm run logs` reads them back, by
  failure, job, session or server run. Session files carry a schema
  version; a file from a newer version of the app is left untouched.
- The server listens on `127.0.0.1` only. It refuses a request with a foreign `Host` header or
  from another site.
- The optional bank MCP server (`mcp-servers/israeli-banks`) lets an agent fetch transactions
  by hand. The app does not need it. It reads per-provider 1Password items, and every MCP tool
  carries annotations. For the budget, agents use YNAB's own MCP server; this project has none.
- The review MCP server lets an agent propose payees, categories and memos on rows still
  pending review, and read each account's balance-check state, through the running app's own routes. Proposals show with an "Agent" chip and
  wait for a person's approval; it cannot approve, import or close anything.

### Tests and CI

- Jest tests the sync core and the MCP servers, and Vitest the web app. A scenario suite runs
  the real worker, session files and route handlers together. Playwright runs the screens end
  to end, against simulated syncs and fake credentials. Guard tests in `src/ci/` keep the docs,
  the workflows and several code rules in step with the source.
- CI runs on every pull request, and not again after a merge: a secret scan, lint, format check,
  typecheck, every test with coverage thresholds that only go up, the tests again in UTC and
  on Node 22, a build, a start-up check of the MCP servers and the end-to-end suite. A
  pull request that changes only documents skips the UTC, Node 22 and end-to-end jobs. No CI
  job reaches a bank or a real budget.

## Known issues and limits

### Providers

- **Isracard and Amex block automation by IP address** (HTTP 429 "Block Automation") for days,
  and waiting is the only fix. Keep lookbacks short, and never retry in a loop.
- **OneZero allows one phone sign-in per account.** A token refresh signs the OneZero phone app
  out, and signing in to the phone app revokes the app's token. Each refresh is a phone call
  ([decision 100](decisions/0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md)).
- **Max and Amex** have not been run against a real account on the current library version.
- **Only these six providers.** The scraper library also knows Bank Leumi, Discount Bank,
  Mercantile Bank, Mizrahi-Tefahot, Bank Otsar Ha-Hayal, First International Bank, Union Bank,
  Bank Massad, Bank Yahav, Behatsdaa and Beyahad Bishvilha. The app does not sync them: an
  account mapped to one is a configuration error on the dashboard and the sync screen
  ([decision 147](decisions/0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md)).
  The optional MCP server can still fetch from them.
- **A change on a bank's website can break its provider** until the library or the patch
  catches up. CI cannot notice, because it cannot reach a bank. Each patch change is tracked
  against upstream in [patches/UPSTREAM.md](patches/UPSTREAM.md).
- **OneZero needs its app's client certificate in a local file** (`config/onezero-client.pem`),
  which the repository does not ship ([setup](reference/setup-and-integrations.md)). OneZero
  rotates the certificate about once a year; sign-ins fail until the file holds the new one.

### Reconciling

- **The app's reconcile gate binds the app only.** Agents can read reconcile state
  (`review_reconcile_status`) but cannot commit or change a row's cleared status. A YNAB writer
  outside the app can set or clear `reconciled` with no balance gate: YNAB's own MCP server,
  connected with write access, can. "Never un-reconciles" holds for this app only
  ([decision 157](decisions/0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)).
- **YNAB's "last reconciled" date does not move.** YNAB's API has no reconcile operation and
  cannot set an account's `last_reconciled_at`, so the app's Reconcile locks the cleared rows but
  YNAB still shows its earlier "Reconciled N days ago". The app shows its own reconcile date, and
  its balance check starts from the newest `reconciled` row as well, so nothing in the app depends
  on YNAB's date. To move YNAB's date, reconcile the account in YNAB: with every cleared row
  already locked, it only records the date.
- **A card's bill check can show a false "Off by", never a wrong lock.** A card payment that
  falls 1–3 days before a later billing date can be counted for the wrong bill; two off-cycle
  bank debits of equal sum on one day are kept as one (both payments still pair); and a Visa Cal
  instalment dated after today is listed as at the bank but not in YNAB until a sync can import
  it. Each shows as a mismatch or an extra listed row, and nothing is reconciled by it.

### Sync and import

- If you delete an imported transaction in YNAB, the app cannot import it again: YNAB keeps its
  import id and drops the new copy. The app says so on the row and in the import summary, and
  from then on keeps the row under "Ignored" (Un-ignore puts it back). Enter it in YNAB by hand
  if you want it.
- If YNAB does not answer an import in time, the app cannot tell whether YNAB saved the rows.
  Importing again never creates a second copy, but it holds back a row without a bank
  identifier (a charge still pending at the card company): sync the account again, and the new
  sync offers that row only if YNAB does not have it. Until a row is settled, only its approval
  can change.
- If one request of a multi-request sync fails while others succeed, the app still writes a
  review session with the rows that were fetched and marks the account "Partly synced" with the
  missing dates; Retry fetches only the missing dates (except on a block, configuration, or
  expired-token failure), and no balance check is saved from that run.
- Every sync writes a new review session, and older open sessions of the same account stay
  open. The dashboard and the review use the newest, but the Sessions page lists them all, and
  an older one can still be imported.
- Session files keep full bank rows in plain text under `data/sessions/`. They are kept until
  you set a retention period (`YNAB_SYNC_SESSION_RETENTION_DAYS`, in days); then a finished
  session is removed that long after it finished. An open review is never removed, so the
  older open sessions above stay.
- A running sync's state is held in the server's memory. Restarting the app mid-sync loses the
  progress screen. Sync again: matching makes that safe.
- Leaving the sync screen inside the app cancels the sync, except in the moment before the
  server has answered the start request.
- YNAB ignores a category change on an existing split, so the app never edits one. Turning a
  pending scheduled transaction into a split is unproven, so the import reads the result back.

### Configuration and logs

- The app's diagnostics go to its terminal and to `data/logs/events.jsonl` (owner-only,
  rotated, credentials removed). Messages from Next.js itself reach the terminal only and are
  not redacted. No route serves the log. It does not hold which rows matched (the session file
  does), what YNAB wrote when it refused a request, or the message of an error in the browser.
- The israeli-banks MCP server reads each credential on every fetch.
- Every 1Password call is bounded at 120 seconds, per call, and the server waits for it. Saving
  the OneZero token makes up to three calls, so a save that times out at several steps can hold
  the server for several minutes.
- The app reads 1Password only when it starts. A password changed there, or an account added to
  `config/accounts.json`, needs a restart.
- `npm run doctor` checks that each login's item exists and has every field
  `planCredentialSources` will ask for (`op item get` returns item JSON to the process; the parser
  drops every `value` and keeps only field IDs and labels, never printing or logging values).
- The review MCP server needs the app running and as new as itself: rebuild and restart the app
  after pulling a change to it. It refuses an older app before writing anything.

### Platforms and dependencies

- **macOS** is the supported platform for real syncs, and the only one where they have run. No
  CI job runs on it: the test suites are run on a Mac during development.
- **Linux** runs the demo and the test suites: CI runs every test, the build and the end-to-end
  suite there. No real bank sync has been tried on Linux. The launcher opens the browser with
  `xdg-open`, and prints the address if it is missing.
- **Windows** is not supported. The server stops a sync by signalling the worker's process
  group (`web/src/lib/sync-jobs.ts`), which only POSIX systems have.
- **`npm audit`** still reports advisories in Puppeteer's dependencies (pulled in by the scraper
  library) and in the jest test runner's file-matching packages. They clear only when the
  scraper library or jest releases a version that moves them; the "fix" npm offers is a
  downgrade. Each one is listed, with whether it can be reached, in
  [decision 120](decisions/0120-accept-the-advisories-that-only-an-upstream-release-clears.md).
  CI has no blocking audit step.

## Planned

- **Reconciling further:** read the card balance Isracard and Amex hide today.
- **A shorter Isracard pause:** measure whether the pause between Isracard sign-ins can be
  shortened without raising the bank's automation block.
- **A browser profile kept per provider:** reuse one provider's cookies across syncs, so a bank
  sees a returning device instead of a new one each time.
- **Upstreaming the patch:** offer upstream the changes it has no equivalent for, such as the
  Cloudflare wait and the card-balance skip, so fewer hunks need carrying
  ([patches/UPSTREAM.md](patches/UPSTREAM.md)).
- **A review on every push:** have the automated review read each new push of a pull request,
  not only the first.
- **MCP distribution:** publish `israeli-bank-sync-review` to npm and list its four tools and
  annotations in the MCP registry. The bank server stays private until the maintainer decides
  how to ship the patch to `israeli-bank-scrapers`.

## Changelog

The dated development log lives in the project's private history. Public changes are recorded
in `CHANGELOG.md` from the first release, and those after the last one in `changelog.d/`.
