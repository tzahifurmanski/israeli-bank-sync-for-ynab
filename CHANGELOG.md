# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- macOS: `npm run service -- install` starts the app when you log in and keeps it running in the
  background, on this machine only. It shows the launchd agent file and asks before writing it.
  `uninstall` removes it and `status` says how it is doing.
- Review rows now show the original foreign currency and amount (e.g., `USD 40.00`) beside the
  charged shekel amount and the instalment position (e.g., `4 of 12`) when the bank reports
  them.
- Added an off-by-default "Details in memo" preference (`data/preferences.json`, toggled on the
  review screen) that seeds new row memos during sync and offers a one-click memo hint in review.
### Changed

- A failed account on the sync screen shows its full message, what to do, and an error code with
  the job's reference that you can copy.
- The app reads each bank login from its own 1Password item, all in one call when it starts. The
  single `YNAB-Sync-Credentials` note is no longer read, and `npm run setup:credentials`, which
  built it, is gone. If you kept the items the note was built from, they are read as they are.
  **If you ever changed a password in the note itself, first put it in that login's item too:** an
  old password there would be sent to the bank, and repeated wrong ones can lock the account.
  To drop those copies and use your original logins, point to them with `logins` (below). Go
  through one start and one sync before you delete the note or a copy. OneZero needs one phone
  call unless its token is already in the `YNAB-Sync-Credentials-tokens` item.
- `scripts/onezero-get-token.ts` saves the token where the app keeps it, not in the OneZero item.
- The app's log is now `data/logs/events.jsonl`: one JSON record per line, with an event name, an
  error code and the ids that tie records together, kept longer (ten files of 5 MB). An older
  `ynab-sync.log` is left where it is and no longer written; delete it when you do not need it.

### Fixed

- The Sessions page with no sessions says to run a bank sync from the dashboard, and links to it.
  It used to say to run one from the CLI.
- "Cancel sync" says "Sync cancelled" only once the app has confirmed it. When the sync was already
  over, or the app did not answer, the message says that instead.
- When a sync cannot read the app's own files (the list of ignored rows, the learned payees, the
  results of earlier sign-ins), `npm run logs -- failures` now lists it. It used to be a line among
  the ordinary ones, or no line at all. A card row whose billing day cannot be read is counted in
  the log too, because a balance check cannot place it on a bill.
- Review: when your accounts cannot be loaded for the transfer picker, or a row that changed
  meanwhile cannot be shown as it is now, the screen says so. The picker just had no accounts, and
  the row kept its old values.
- If the record that you accepted YNAB's notice cannot be read, the log now says why the notice is
  shown again.
- If the app cannot read its folder of review sessions, it now says so. It used to show no
  sessions, as if every review were finished, and would have let you reconcile an account whose
  review was still waiting.
- Reconcile now stops when a single review session file cannot be read, and names the file. The app
  used to leave that file out and could reconcile an account whose review was still waiting in it.
  Repair the file, or move it out of `data/sessions`, and reconcile again.
- The log and the sync screen no longer repeat the piece of a file that Node quotes when the file is not valid JSON. Of
  a damaged session file, that piece could be a payee.
- Isracard and Amex: when the bank stops the sign-in at its first step, before the password is
  sent, the sync screen says so and what to try, instead of "unknown error during login". It also
  shows what the bank's answer looked like, so a repeat can be diagnosed.
- YNAB's notice: if the app does not answer while it checks the notice, or after
  "I understand", the screen now says it could not reach the app and offers "Try again" after
  15 seconds, instead of staying blank or leaving the button greyed out.
- Reconcile: an account with more than a year of history can be reconciled. The app summed
  only the rows YNAB lists by default, about the last year, so the total fell short of YNAB's
  cleared balance and Reconcile was refused with a message about the balance. It now reads the
  whole history, and that refusal says what it means.
- Balance check: rows you import after a check no longer stay listed as "At the bank, not in
  YNAB". The account page and "Reconcile all matching" now match the check's bank rows against
  YNAB as it is now, so the lists follow an import or a row you mark cleared or uncleared,
  without another bank sign-in.
- Balance check: a card checked by its bill now follows YNAB too. Rows you import or change after
  the check count toward the bill, and a new card payment shows up under "Card payments to clear",
  without another bank sign-in. A card you reconciled shows its next bill once that one matches,
  or "Off by" if a row of the reconciled bill changes. Reconcile refuses if the bill is not the
  one on screen, or if it would lock more rows than it said.
- Balance check: an account's page now reads only that account. After "Mark cleared" or "Mark
  uncleared" it used to read every other account's check again too, with the YNAB requests that takes.

### Added

- Undo the last Approve or Ignore in review, including a bulk action, from its toast or with
  Cmd/Ctrl+Z. Undo reports how many rows it restored and how many it skipped after later edits.
- `logins` in `config/accounts.json` says where each login is in 1Password: its vault, its item and
  its field names, each optional. Logins can be in different vaults, and an item you already have
  works as it is. The bank MCP server and the fallback scripts follow it too.
- `npm run doctor` checks that every login is in its vault and has every required field, naming
  missing items or fields and how to add or map them under `logins`.
- `npm run logs` explains what happened: the last failures with what each code means and what to
  check, or everything about one sync, review session or server run. It only reads, and prints no
  transaction.
- The log says which version and configuration the app started with, when a run ended without
  stopping properly, and any error that nothing caught, which until now reached only the terminal.
- The log now holds every change you make in the app, every request it refused or failed, and
  errors in the page itself, which are recorded without their message because it could quote a
  transaction. A failure on the screen shows a short reference, and `npm run logs -- trace` with
  that reference shows what happened.
- The log now follows a sync or a balance check from your click to its end: each step of the sync,
  the bank's own error text when a sign-in fails, how the sync process ended if it stopped early,
  and each request to YNAB with its status and time. Cases that used to pass without a word are
  recorded too, such as a sign-in that lists no account. A review session records which matching
  rule tied each bank row to its YNAB transaction, and `npm run logs -- session` counts them.
- Every import now leaves a record of what it did: the transactions YNAB created and updated, and
  why each other row failed. `npm run logs -- session` lists the imports of a session. Reconciling,
  the OneZero phone code and saving to 1Password are recorded in the log too, with the cause when
  they fail.
- A sync now also saves each account's balance, or a card's bill, from the same sign-in. After you
  import, the dashboard compares it with YNAB and you can reconcile, with no "Check balances" and no
  second sign-in to the bank. While a sync's rows wait for review, the account says "Import its rows
  first", unless it is still reconciled, and its page links to the review. A sync that gets no
  balance keeps the one an earlier sync saved, and the page says that the later rows are not in it.
  The rows a sync puts in review are the same as before. "Check balances" stays for accounts with no
  balance from the last day, and "Check again" reads one anew. A card synced for a short period can
  show "Off by" when the sync did not reach the bill before this one; the account's page says so,
  and "Check again" compares them all.
- Balance check: results are kept for a day instead of an hour, so you can check once, leave and
  come back to work through the differences and reconcile. The dashboard says when the balances
  were checked and signs in only for accounts with no current result ("Check balances (2)");
  "Check again" there, and on each account's page, reads the balance anew.
- Balance check: Isracard, Amex and Visa Cal cards are now checked against their bill, the way
  you reconcile against a statement, instead of a balance that never matched. The chip names the
  bill ("Matches the 10 Jan bill", "Off by ₪X from the 10 Jan bill"), and its page lists the bills
  compared and counts the rows on a later bill and the card payments not cleared in YNAB. A card
  payment made from your bank stays uncleared on the card's side, so the page lists it under
  "Card payments to clear" with Mark cleared, and the bill matches once it counts. Reconcile
  locks the rows up to that bill, and those payments, after a confirm ("Reconcile 4 rows up to
  the 10 Jan bill? They lock in YNAB."); it is refused if a payment is still uncleared or the
  rows no longer add up to the bill. A second click does nothing more. "Reconcile all matching" lists a
  matching card by its bill, with how many rows it would lock, when it has no payment to clear. The demo gains two cards that
  reconcile by bill.
- YNAB's notice, once. YNAB's terms ask every program that uses its API to show that it is not
  officially supported by YNAB, and to have you acknowledge that before it works. The app now
  shows that notice the first time it starts, after 1Password, and works once you click
  "I understand"; until then nothing reaches YNAB. It asks again only if YNAB changes the text.
  The demo does not show it. The README's Disclaimer and SECURITY.md now also say what YNAB's API
  terms say about bank credentials, and what the app does with yours.
- Reconcile a matching account; mark a listed row uncleared or cleared. When an account's fresh
  check matches YNAB's cleared balance to the milliunit, a Reconcile button (and "Reconcile all
  matching" on the dashboard) marks its `cleared` YNAB rows `reconciled` after a confirm
  dialog, with no adjustment row. A listed row can be marked uncleared, or a done row cleared, so
  a balance can be made to match. The app never changes a `reconciled` row. The review MCP
  server's status tool now shows `reconciled`.
- Balance check: "Check balances" on the dashboard signs in once to each bank login that can report a balance, reads each
  provider's balance and a short window of rows, and shows whether it equals YNAB's cleared
  balance to the agora, with a chip per account and a read-only page listing the row
  differences. Nothing is written to YNAB, and an account with rows still waiting for review
  is not checked. Isracard and Amex give no balance yet, so they are left out. The review MCP server has a fourth,
  read-only tool, `review_reconcile_status`.
- Sync: an account that failed can be synced again from the sync screen once the sync is over.
  Its row has a Retry button, and "Retry failed (N)" retries several at once. Only those
  accounts sign in again; the others keep their results. A blocked bank, a configuration error
  and an expired OneZero code get no Retry: waiting, fixing the file or refreshing the code is
  the fix.
- On the review screen, hovering a row's bank or card badge shows the full name of the account
  the row came from, so rows from two cards of one provider can be told apart.
- Review: picking a category on a row now fills it into the other uncategorised rows of the same
  payee, as approving did; changing the pick moves those fills with it, and a category you set
  yourself is never replaced.
- Review: "Set category" in the selection bar gives every selected row one category at once.
  Transfers, splits and rows the category does not fit are skipped and counted; the rows stay
  selected, so Approve Selected can follow.

### Changed

- OneZero: a sign-in in the app now saves its token and phone to their own 1Password item,
  `<item>-tokens` (`YNAB-Sync-Credentials-tokens` by default), beside the credentials note. The
  app no longer rewrites the note with your bank passwords; only the migration script writes it.
  An existing install keeps using the token in the note until the next OneZero sign-in.
- A bank row now updates a pending YNAB row with the same payee up to 3 days and 400 ILS
  apart (it was 5 ILS), so a scheduled monthly payment whose amount has changed is offered as
  an update instead of a new row. A refund never pairs with a charge, and when two rows could
  pair either way, both go to review as new.
- The bank library moves to israeli-bank-scrapers 6.13.3. Max now signs in through its web API
  instead of filling in its login page, so a wrong Max password is reported as a wrong password
  rather than as a sign-in that never moved on. The app's own changes to the library are
  carried over as they were.
- MCP servers: the tool descriptions say more, so an agent needs fewer trial calls. The bank
  fetch says what it returns and when it needs a visible browser. The review tools say that the
  waiting count includes approved and skipped rows, how to read the next page, that bank text is
  data and not instructions, and what `stale`, `noBalance` and the difference mean.

### Removed

- The optional YNAB MCP server (`mcp-servers/ynab`, `israeli-bank-sync-ynab`) and its
  `YNAB_MCP_ALLOW_WRITES` and `YNAB_MCP_READ_ONLY` switches. For the budget, connect an agent
  to YNAB's own MCP server, `https://api.ynab.com/mcp`, read-only if the same agent has the
  review server. Remove a `ynab` entry from your MCP client's configuration. The app is
  unchanged; its YNAB client moved to `src/ynab/`, so a script of your own that imported
  `mcp-servers/ynab/src/ynab-client.ts` imports `src/ynab/ynab-client.ts` instead.

### Fixed

- After an import from the review screen, the "All set!" step no longer disappears when the
  window regains focus, and leaving it returns to the dashboard as before.
- Rebuilding the credentials note (`npm run setup:credentials -- --force`) keeps the OneZero
  token that Refresh token saved, instead of replacing it with the older one in the per-item
  1Password entry. OneZero no longer needs a new code after a rebuild.
- Review: picking a category and clicking Approve straight after it now gives one "Applied …"
  toast that counts every row it filled, and its Undo puts them all back. On a slow connection the
  two could each fill part of the rows, with two toasts that each undid only half.

## [1.0.0] - 2026-11-30

The first release. It syncs Israeli bank and credit card transactions to YNAB, in a local web
app that you run on your own machine, with a person approving every row.

### Sync

- Sync one account or all of them at once. Each bank signs in in its own lane, with a pause
  between two sign-ins to the same bank, and cards that share one login are fetched with one
  sign-in.
- Choose a lookback of 1 to 12 months. A long lookback is split into requests the bank accepts,
  and "Sync all" asks first when the lookback is over one month.
- The sync screen shows each account's progress, counts every pause down, and has a Cancel
  button. A finished sync's background process ends at once.
- Failures come with readable messages. A problem in a configuration file is named, with the
  line or the path and what to change, and never repeats a value from the file.
- The dashboard says how many accounts need syncing, and says everything is in sync only when
  every account is up to date. Its greeting follows the time of day on your machine.

### Review and import

- Every bank row is matched against your budget, strongest evidence first: the import id, the
  app's record of earlier reconciliations, date and amount, pending and scheduled transactions,
  and transfer placeholders. A row that matches nothing is offered as new.
- Categories are suggested from payee aliases the app has learned, from the payee's history in
  YNAB, and from your own category rules. With no evidence, a row gets no category.
  `Inflow: Ready to Assign` is never put on an expense, and hidden or deleted categories are
  never offered.
- Review one account or many on one screen: pick a category, rename the payee, edit the memo,
  turn a row into a transfer, or split it across categories.
- Approve or Ignore each row. An ignored row is not offered again until you Un-ignore it.
  Approving a row fills its category into the same merchant's other uncategorized rows, with an
  undo; those rows still wait for your approval.
- Import writes only approved rows: new transactions, updates to pending transactions,
  transfers and splits. A row with no category, transfer target or complete split cannot be
  approved.
- A finished review opens read-only, and an imported row is read-only in any review. Un-ignore
  in a finished review releases the row for the next sync.
- When YNAB does not answer an import in time, importing again never creates a second copy. A
  row YNAB may already have cannot be edited until it is settled, and a row counts as created
  only when YNAB holds a live copy.
- A transaction deleted in YNAB cannot be imported again. The app explains why and keeps it
  under "Ignored", where Un-ignore puts it back.
- When the app cannot record what a review decided, or has to set a record file aside, the
  review screen and the dashboard name the kept copy and what to do, and keep the notice until
  you dismiss it. An account whose review could not be finished after an import is named on the
  dashboard with the reason.
- Amounts are formatted by one rule everywhere, rounding half an agora away from zero.

### Providers

- Bank Hapoalim, Visa Cal, Isracard, Max, OneZero and Amex are supported. Only those six can
  be configured: an account mapped to any other bank is a configuration error that names the
  file and the place in it, and lists the providers the app syncs. Amex runs on Isracard's platform and has its own
  dashboard tile and sync row.
- Hapoalim, Isracard and Amex sign in through a visible browser window, so you can type a
  text-message code or tick a "verify you are human" check. Visa Cal retries a rejected or
  unfinished sign-in once when the last sign-in with that login worked.
- OneZero uses the bank's API and a long-lived token the app reuses, with a "Refresh token"
  button for when it expires. It needs the OneZero app's client certificate in a local file,
  and the app warns when other users of your computer can read that file.
- Provider rules, category rules and payee aliases are local configuration files you edit. A
  rule's target account matches your YNAB account name ignoring differences in spacing, and
  `npx tsx scripts/check-provider-rule-targets.ts --run` checks every target without syncing.

### Credentials

- All credentials live in one 1Password secure note that the app reads once at start. Real
  syncs need 1Password and its CLI; the demo does not.
- Saving the note never leaves it missing: the old note is set aside, the new one is created,
  and only then is the old one deleted. A 1Password call that gets no answer stops after 120
  seconds, and the start-up screen offers Retry.
- The sync worker and its browser get only the environment variables they need, never a token
  or other secret from your shell.

### Security and privacy

- The server listens on `127.0.0.1` only and refuses a request with a foreign `Host` header or
  from another site. No route returns a credential, and secret values are removed from the
  app's messages.
- Diagnostics go to a private log file, `data/logs/ynab-sync.log`, with secret values removed.
  It rotates, and only your user can read it.
- Writes to the local decision records and alias files are atomic and keep backups.
- Finished review sessions can be removed after a number of days you choose
  (`YNAB_SYNC_SESSION_RETENTION_DAYS`). It is off unless you set it.
- Error screens show the app's own page with a way back, never the error's text, which can
  quote bank data. A server failure shows a short reference that its log line carries too.
- Every page carries a footer saying the project is not affiliated with YNAB or any bank or
  card company, and that it is free software under AGPL-3.0-only with no warranty. The app asks
  search engines not to index it.
- The app has a light look only, whatever your computer's appearance setting.

### Demo mode

- `npm run demo` runs the whole app on invented data, with demo banks, a stand-in YNAB on your
  machine and six accounts: no bank, no YNAB account and no 1Password. A banner marks every
  page, a network guard refuses connections off your machine, and Ctrl-C stops it and removes
  its temporary files.

### Agents and MCP

- Optional MCP servers let Claude Code read bank transactions and write to YNAB. The app does
  not need them, and they run from a clone; they are not published as packages.
- Every MCP tool is annotated. The YNAB server is read-only unless its entry sets
  `YNAB_MCP_ALLOW_WRITES=1`, and `YNAB_MCP_READ_ONLY=1` keeps writes off even then. The bank
  server's fetch tool is marked as not read-only, because each call is a real sign-in that can
  send an SMS code, lock an account or get your address blocked.
- The `review` server lets an agent read the sessions waiting for review and propose a payee,
  a category and a memo on pending rows, through the running app. Each proposal shows an
  "Agent" chip and waits for your approval. The server cannot approve, skip, import or close
  anything, "Approve high-confidence" skips rows an agent wrote on, and an approval from a tab
  that has not seen the latest proposal is refused until it reloads.
- `docs/agents.md` shows how to give a review agent only the review tools and says why: the
  app's routes accept any program on your machine. The README shows how to register the servers
  in Claude Code, and `docs/agents.md` has the configuration for Cursor, Codex CLI and VS Code.
- `docs/openapi.yaml` describes the app's HTTP routes (OpenAPI 3.1), and `llms.txt` is a short
  map of the project for an AI agent.

### Setup and tooling

- `npm run app` builds and starts the app and opens your browser. It warns when `node_modules`
  does not match the lock file or a patch, or Node is too old, and rebuilds when `patches/` or
  `.nvmrc` change.
- When the app is already running, `npm run app` says whether it was built from this checkout.
  After a change to the app's code it says the running app is out of date and how to rebuild,
  and never stops the app for you. The README's "Updating" section has the steps.
- `npm run doctor` checks what a real sync needs before you try one: Node, the install and the
  scraper patch, a Chrome that starts, each file in `config/`, the OneZero certificate, port
  3141, whether the web build is current, and the 1Password CLI with the credentials note in
  its vault. Each line says ok, warning or problem with what to do, and it exits 1 on a
  problem. It changes nothing; `--no-op` skips the 1Password check.
- `npm run setup:credentials` builds the 1Password note from your per-provider items.
- `npm install` downloads no Chrome. Run `npx puppeteer browsers install chrome` once before a
  first real sync; a sync that finds no Chrome stops with that command in its message.
- Next.js telemetry is off for the build and server that `npm run app` starts.
- Tests cover the sync core, the MCP servers and the web app, plus a scenario suite that runs
  the real worker and routes together and end-to-end tests of the screens. CI runs a secret
  scan, lint, formatting, type checks, every test with coverage thresholds, a build and a
  start-up check of the MCP servers. No check reaches a bank or a real budget.

### Platforms

- macOS is the supported platform for real syncs. Linux runs the demo and the tests, with
  `xdg-open` opening the browser. Windows is not supported.
- Node.js 22 or later.

### Project

- The licence is AGPL-3.0-only. `NOTICE` and the README name the copyright holder, who offers a
  separate commercial licence, and the README's disclaimer covers use with your own accounts,
  bank lockouts, reviewing what you import and the OneZero certificate you supply.
- `docs/process.md` says how the project is built: coding agents write most changes, the
  maintainer approves every merge, and a person approves every imported row.
- Every package, the MCP servers and `docs/openapi.yaml` report version 1.0.0.

### Known limits

Isracard and Amex block automation by IP address for days, OneZero keeps one phone sign-in per
account, and Max and Amex have not been run against a real account.
[docs/STATUS.md](docs/STATUS.md) lists every known limit.

[Unreleased]: https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/releases/tag/v1.0.0
