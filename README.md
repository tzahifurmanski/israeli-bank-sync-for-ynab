# Israeli Bank Sync for YNAB

[![Licence: AGPL-3.0-only](https://img.shields.io/badge/licence-AGPL--3.0--only-blue)](LICENSE)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](package.json)

**Bank and card transactions, reviewed by you before they reach your budget. Never by guesswork.**

![A recording of the demo on invented data: Sync all fetches eight demo accounts at once, the review screen suggests a category for most rows, a person picks one for a toy shop and approves rows, the import writes 21 transactions to the demo's stand-in budget, and the dashboard then shows how each account's balance compares](docs/images/demo.gif)

## Is this for you?

- **For:** someone in Israel who budgets in [YNAB](https://www.ynab.com), has their logins in
  1Password, uses a Mac, and wants to approve what reaches the budget.
- **Not for:** someone who wants rows to arrive with no review, wants a spreadsheet or another
  budgeting app, or is on Windows.

## Try it in four commands

No bank, no YNAB account and no 1Password needed. Clone the repository, then install and start
the demo:

```bash
git clone https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab.git
cd israeli-bank-sync-for-ynab
npm install
npm run demo
```

The demo's launcher, server and sync worker refuse any connection off your machine
([the demo](#the-demo) has the details). `npm install` downloads no browser: the Chrome that real
bank sign-ins use is a separate, one-time step ([Real setup](#real-setup)).

The first `npm run demo` builds the web app once. Timed on an Apple M4 Max on a fast connection,
`npm install` took about 7 seconds from an empty npm cache and the first `npm run demo` was
ready after 15 seconds. Later starts take about a second. Expect longer on a slower machine or
connection.

## Contents

- [Why this exists](#why-this-exists)
- [Related projects](#related-projects)
- [What it does](#what-it-does)
- [The demo](#the-demo)
- [Real setup](#real-setup)
- [For AI agents](#for-ai-agents)
- [How it is built](#how-it-is-built)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [Disclaimer](#disclaimer)
- [Licence](#licence)

## Why this exists

YNAB's own bank import (Direct Import) covers banks in the US and Europe, not Israeli banks
and card companies. Getting their transactions in means signing in to each provider's website
or app interface with your own credentials, which the open-source
[israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers) library does. Tools
built on it export the transactions automatically. This one stops before your budget: every
row is matched against what YNAB already holds, payees and categories are suggested
deterministically (your YNAB history, payee renames you taught it, rules you wrote), there is
no AI in the money path, and nothing is imported until a person approves it.

Tools that write straight to the budget rely on an import id to know a row they already sent, so
a change in how that id is built can bring rows in a second time. This app puts a review step
in front: it matches each bank row against what YNAB already holds, a person approves every row,
and a person can reconcile an account when its balance check matches.

## Related projects

Two well-known open-source projects build on the same
[israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers) library. As their
READMEs describe them (November 2026):

| | This project | [Caspion](https://github.com/brafdlog/caspion) | [moneyman](https://github.com/daniel-hauser/moneyman) |
|---|---|---|---|
| Sends transactions to | YNAB | Google Sheets, YNAB, Excel (CSV) or a JSON file | YNAB, Actual Budget, Google Sheets, Buxfer, Azure Data Explorer, PostgreSQL, Telegram, a web address, local JSON files |
| How it runs | A local web app; you start each sync | A desktop app, with a command-line mode for scheduled runs | On a schedule in GitHub Actions, or in a self-hosted Docker container |
| A person approves each row before it is written | Yes, on the review screen | Not described in its README | Not described in its README |
| Balance check and reconcile | Yes: when an account's balance check matches, you click Reconcile | — | — |

If you want transactions to arrive on a schedule without a review step, or in a spreadsheet or
another budgeting app, one of those fits better. If you are switching to this app from Caspion
or moneyman, see [Coming from Caspion or moneyman](docs/coming-from-caspion-or-moneyman.md).

## What it does

- **Matches before it creates.** Each bank row is matched against the budget, strongest evidence
  first: the import id, the app's record of earlier reconciliations, date and amount, pending
  and scheduled transactions, and transfer placeholders. Only a row that matches nothing is
  offered as new, so syncing the same month again does not offer what YNAB already holds.
- **Updates pending transactions.** A matching YNAB transaction that is still uncleared, such
  as one you entered by hand, is updated instead of duplicated: it takes the bank's date and
  amount and keeps your memo (a split keeps its own lines).
- **Transfers and splits.** Make a row a transfer to another YNAB account, or split it across
  categories. Provider rules can mark transfers and card payments for you.
- **Suggests, never decides.** A category comes from a payee rename the app learned from you,
  then from the payee's history in YNAB (money in and money out kept apart), then from your own
  category rules. With no evidence, a row gets no category, and a row without one cannot be
  approved. `Inflow: Ready to Assign` is never put on an expense, and hidden categories are
  never offered.
- **Learns as you review.** Renaming a payee is remembered for later syncs. Approving a row
  fills its category into the same merchant's uncategorized rows in the review, with an undo;
  those rows still wait for your approval.
- **Ignore is remembered.** An ignored row is not offered again until you Un-ignore it.
- **Rules you own.** Provider rules, category rules and learned payee renames are local JSON
  files, validated against a schema; a broken file is named with the line or path and what to
  change.

### Supported providers

| Provider | Sign-in | Notes |
|---|---|---|
| Bank Hapoalim | A visible browser window | The bank texts a code the first time you sign in from a new device; you type it in that window |
| Visa Cal | Headless browser | A rejected or unfinished sign-in is tried once more when the last sign-in with that login worked |
| Isracard | A visible browser window | The login page can ask you to tick "verify you are human". Isracard blocks automation by IP address for days after too many sign-ins, so keep lookbacks short |
| Max | Headless browser | Not yet run against a real account on the current scraper library version |
| OneZero | No browser: the bank's API | The first sign-in needs a code read out in a phone call; after that the app reuses a long-lived token. Needs the OneZero app's client certificate in a local file (below). OneZero keeps one phone sign-in per account, so a token refresh signs the OneZero phone app out |
| Amex | A visible browser window, as for Isracard | Runs on Isracard's platform, so it shares Isracard's "verify you are human" check, its IP block and its pause between sign-ins. Never run against a real account |

**Not supported.** The scraper library also knows Bank Leumi, Discount Bank, Mercantile Bank, Mizrahi-Tefahot, Bank Otsar Ha-Hayal, First International Bank, Union Bank, Bank Massad, Bank Yahav, Behatsdaa and Beyahad Bishvilha, but the app does not sync them: nothing in it was built or tested for them. An account mapped to one of them is a configuration error, named on the dashboard and on the sync screen. The optional [MCP server](mcp-servers/israeli-banks/README.md) calls the library directly and can fetch from any of them.

The lookback is 1 to 12 months. Each bank syncs at the same time as the others, with a pause
between two sign-ins to the same bank, and cards that share one login are fetched with one
sign-in. A change on a bank's website can break its provider until the library or this
project's patch to it catches up ([docs/STATUS.md](docs/STATUS.md) lists every known limit).

## The demo

`npm run demo` runs the real app on invented data: eight demo accounts, demo banks and a
stand-in YNAB on your machine. Sync, review and import all work, and the import goes to the
stand-in. The first run builds the web app once before it starts. It opens
http://localhost:3151 (or a free port when that one is taken), a banner on every page says the
data is invented, and Ctrl-C stops it and removes its temporary files.
`npm run demo -- --help` lists the options.

While it runs, a network guard in its launcher, server and sync worker refuses a connection,
lookup or datagram to anything off this machine. The guard is a backstop inside those three
processes, not a sandbox: a child process they start (the one-time `npm run build` of a first
run, `ps`, the browser opener, the esbuild binary that transforms TypeScript) runs without it
([SECURITY.md](SECURITY.md), [decision 129](docs/decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)).
`git clone` and `npm install` use the network as usual.

![The review screen: twenty-two invented transactions from six demo accounts, most with a suggested category and where it came from (history or a rule), and two rows that still need a category](docs/images/demo-review.png)

<table>
  <tr>
    <td width="33%"><img src="docs/images/demo-dashboard.png" alt="The dashboard after a sync: 22 transactions wait for review in six of the eight demo accounts, and each account that has some says to import its rows first"></td>
    <td width="33%"><img src="docs/images/demo-sync.png" alt="A sync in progress: seven accounts done, and the second Max sign-in waiting out a 6-second pause, counted down on screen"></td>
    <td width="33%"><img src="docs/images/demo-import.png" alt="The import dialog: 19 new transactions to create, 2 pending updates and 1 skipped, across 6 accounts"></td>
  </tr>
  <tr>
    <td>The dashboard: what each account is waiting for</td>
    <td>Sync all: every bank at once, with each pause counted down</td>
    <td>Import: only the approved rows, summed up before anything is written</td>
  </tr>
</table>

The recording and the screenshots are the demo, on invented data. `scripts/demo-recording.ts`
and `scripts/demo-screenshots.ts` regenerate them from a running demo.

## Real setup

### Prerequisites

- **Platforms.** macOS is the supported platform for real syncs: it is where they have run.
  Linux runs the demo and the test suites, and the launcher opens the browser with `xdg-open`
  there, but no real bank sync has been tried on Linux. Windows is not supported: the server
  stops a sync by signalling a process group, which only POSIX systems have. CI runs on
  Linux only; the test suites are run on macOS during development.
- **Node.js 22 or later** (`engines` in `package.json`). CI tests only Node 26, the version in
  `.nvmrc`.
- **1Password and its CLI (`op`), for every real sync.** 1Password is the app's only credential
  store: it reads your bank logins and YNAB token from there when it starts, so a real sync needs a
  1Password account, the desktop app and the CLI, signed in. Turn on the desktop app's CLI
  integration for a biometric prompt. `npm run demo` needs none of this: no 1Password, no bank
  and no YNAB account.
- **A YNAB account** and a personal access token.
- **The Chrome build Puppeteer pins**, for the bank sign-ins. `npm install` does not download it
  (`.puppeteerrc.cjs` sets `skipDownload`) and the demo does not need it. Before a first real
  sync, run `npx puppeteer browsers install chrome` once: naming the browser installs the pinned
  build even with that setting. A sync that finds no Chrome stops with this command in its
  message. `npm run doctor` then checks that it starts: an install that exits without error can
  still leave a broken browser ([why](docs/patches/israeli-bank-scrapers-enddate.md)).

### Set up

1. **Install and build:** `npm install`, then `npm run build`.
2. **Map your accounts:** `cp config/accounts.example.json config/accounts.json`, remove the
   example accounts you do not have and the example `logins` (step 3 is about those), then fill in
   each YNAB account id ([where to find it](#find-your-ynab-account-ids)) and name, its
   `provider`, and, when one login returns several cards, `providerAccountNumber` (the worker
   never guesses a card). Provider rules and category rules are optional:
   `config/provider-rules.example.json` and `config/category-rules.example.json` are templates
   to copy to the same name without `.example`. Every live file is gitignored.
3. **Point the app at your logins.** It reads them straight from your 1Password items, all in one
   call when it starts, and never changes them. Create an item named `ynab_api_token` with your
   YNAB token in its `password` field, in the app's vault: `YNAB-Automation`, or the one you name
   in `YNAB_SYNC_OP_VAULT`. For the banks, either:
   - **keep the logins you already have:** say where each one is under `logins` in
     `config/accounts.json`. Each login can be in its own vault, and nothing is copied
     ([how](#where-each-login-is)); or
   - **create one item per login** in the app's vault, with the names and fields in the table
     below. Then there is nothing to configure.
4. **OneZero only:** put the OneZero Android app's client certificate and key, as one PEM file,
   at `config/onezero-client.pem`. This repository does not ship them
   ([how](docs/reference/setup-and-integrations.md#onezero-client-certificate)).
5. **Check:** `npm run doctor` prints one line per thing a real sync needs (Node, the install
   and its patch, Chrome, each file in `config/`, the OneZero certificate when you map a OneZero
   account, port 3141, the web build, and each login in its 1Password vault), each ok, warning or
   problem with what to do, and exits 1 when something is a problem. It changes nothing and never
   signs in to a bank or to YNAB. Its 1Password check lists the titles in each vault you use and
   reads each login item's JSON via `op item get` (keeping only field IDs and labels; values are
   discarded and never printed or logged), so 1Password may ask you to approve it;
   `npm run doctor -- --no-op` skips that check.
6. **Run:** `npm run app`. It builds the web app when the build is stale, starts it on
   http://localhost:3141, and opens your browser. 1Password asks once, at start. The first
   time, the app shows the notice YNAB's terms ask every program using its API to show (it is
   not officially supported by YNAB) and works once you acknowledge it.

Then: Dashboard → Sync → Review → Import. New transactions arrive in YNAB cleared and
unapproved, for a last look there.

<details>
<summary>Credential items, default names and environment variables</summary>

A mapping in `config/accounts.json` names its login with `itemName`. Without one, the code uses
the default below. Two logins at one provider need a name each, set as `itemName` on their
mappings (for example `Isracard-Alex` and `Isracard-Sam`); accounts that share a login share the
name. Unless [`logins`](#where-each-login-is) says otherwise, that name is also the title of the
1Password item, and the fields have the names below.

| Bank | `provider` key | Default item name | Required fields |
|---|---|---|---|
| Bank Hapoalim | `hapoalim` | `Hapoalim` | `userCode`, `password` |
| Visa Cal | `visaCal` | `CAL` | `username`, `password` |
| Max | `max` | `Max` | `username`, `password` |
| Isracard | `isracard` | `Isracard` | `id`, `card6Digits`, `password` |
| OneZero | `oneZero` | `OneZero` | `email`, `password` (the app gets and keeps the sign-in token itself) |
| Amex | `amex` | `Amex` | `id`, `card6Digits`, `password` |
| YNAB | (none) | `ynab_api_token` | `password` (the API token) |

| Setting | Applies to | Code default |
|---|---|---|
| `YNAB_SYNC_OP_VAULT` | the app and the fallback scripts: the vault of the YNAB token, of the saved OneZero token, and of each login with no `vault` of its own | `YNAB-Automation` |
| `YNAB_SYNC_OP_ITEM` | the app and the fallback scripts: the saved OneZero token is in the item of this name plus `-tokens` | `YNAB-Sync-Credentials` |
| `YNAB_TOKEN_REF` | the app: where the YNAB token is, as `op://<vault>/<item>/<field>` | unset: item `ynab_api_token`, field `password`, in the app's vault. The scripts that call YNAB read `op://YNAB-Automation/ynab_api_token/password` |
| `ISRAELI_BANKS_VAULT` | the `israeli-banks` MCP server: the vault of each login with no `vault` of its own | `Finance` |
| `YNAB_SYNC_APP_URL` | the `review` MCP server | `http://127.0.0.1:3141` (loopback only) |
| `YNAB_SYNC_SESSION_RETENTION_DAYS` | the app | unset (keep every session) |

Every other setting is in [setup-and-integrations.md](docs/reference/setup-and-integrations.md).

</details>

### Where each login is

Add `logins` to `config/accounts.json`, beside `mappings`, for each login that is not an item with
the default name and fields in the app's vault. The key is the account's `itemName` (or its
default name):

```json
"logins": {
  "Isracard-Sam": {
    "vault": "Sam",
    "item": "Isracard website",
    "fields": { "id": "username", "card6Digits": "cardnum" }
  },
  "CAL": { "vault": "Family" }
}
```

- **`vault`**: the vault this login is in. Each login can have its own; without it, the app's vault.
- **`item`**: the item's title; without it, the key.
- **`fields`**: this project's field name, then the name in your item, for the ones that differ. An
  item that 1Password saved from a website usually calls them `username` and `password`. A detail
  your item does not have yet, such as an Isracard card's six digits, is a field you add to it. The
  name here is letters, digits and `_` only: rename a field called `user name`, or use its ID.

A vault or item can be given by its ID instead of its name. Use the ID when the name holds a
character `op` does not take in a reference (`&`, for example) or when two items have the same
title. This prints those IDs and each field's, and no secret:

```bash
op item get "Isracard website" --vault "Sam" --format json |
  jq '{vault: .vault.id, item: .id, fields: [.fields[] | {label, id}]}'
```

A mistake here stops the start with a message naming the login; the app never falls back to
another item. The app reads 1Password only when it starts, so restart it after you change a
password, an item or `logins`.

### Find your YNAB account ids

Each mapping in `config/accounts.json` names its YNAB account by id (`ynabAccountId`: lowercase
hex in UUID shape). Two ways to find it:

- **In YNAB's web app:** open the account. The address is
  `https://app.ynab.com/<budget id>/accounts/<account id>`, and its last part is the account id.
- **From this app, once it starts:** the start uses only each mapping's `provider` and
  `itemName`, and `logins`, so the example's ids can stay until then. Start `npm run app`,
  acknowledge YNAB's notice if it asks, and open http://localhost:3141/api/ynab/accounts in the
  browser it opened: it lists each open account of the budget (`YNAB_BUDGET_ID`, else your
  last-used budget) with its `id` and `name`. The `transferPayeeId` beside them is not needed here.

`ynabAccountName` is a label for you: the app does not match it against YNAB.

### Where your data lives

Everything the app stores is a file in the checkout you run it from, and git ignores all of it.

| Path | What it holds |
|---|---|
| `config/accounts.json`, `config/provider-rules.json`, `config/category-rules.json` | Your configuration |
| `config/payee-aliases.json` | Payee renames the app learned from your reviews |
| `config/onezero-client.pem` | The OneZero client certificate, if you use OneZero |
| `data/sessions/` | One review session per account per sync, with the bank rows in plain text |
| `data/sync-decisions.json` | The ledger: rows already reconciled, and rows you ignored |
| `data/logs/` | `events.jsonl`, one JSON record per line, rotated, credentials redacted, readable only by you |
| `data/sync-timings/` | A timing report per sync |
| `data/service/` | The login service's links to `node` and `op`, if you installed it |
| `config/backups/`, `data/backups/` | Daily snapshots of the ledger and the learned renames |
| `data/ynab-acknowledgement.json` | When you acknowledged YNAB's notice, and for which text; remove it to see the notice again |

Session files are kept until you set `YNAB_SYNC_SESSION_RETENTION_DAYS` (for example `90`); then
a finished session is removed that many days after it finished, except each account's newest
ones. Back up the ledger and the
learned renames yourself: they cannot be rebuilt from YNAB. Your bank and YNAB credentials
are not among these files: they stay in 1Password and in the app's memory.

### Start at login (macOS)

To have the app always there, without a terminal, install it as a launchd agent for your user.
Build first (`npm run build`): the service never builds.

```bash
npm run service -- install     # shows the file, asks, then writes it
npm run service -- status      # installed, loaded, answering?
npm run service -- uninstall   # stops it and removes every file install made
```

- `install` writes one file outside the checkout,
  `~/Library/LaunchAgents/local.israeli-bank-sync-for-ynab.plist`, and links `node` and `op` into
  `data/service/bin`. Run it again after you move the checkout or change where either is installed
  (uninstall before moving).
- The app starts at your **next login**, on http://localhost:3141, this machine only. No browser
  opens. 1Password asks once, as with `npm run app`; if it is locked or not running yet, the app
  shows its credentials screen with a Retry button.
- launchd restarts it after a crash, at most once a minute, and each restart reads 1Password again.
- It never fights an app you started by hand: when port 3141 is taken it does not start, and it
  does not try again until your next login. While it runs, `npm run app` only opens the browser.
- It does not see your shell's variables (`YNAB_SYNC_OP_VAULT`, `YNAB_BUDGET_ID` and the like).
  `install` names the ones you have set; put them in `web/.env.local`.
- Its terminal output goes to `data/logs/service.log`; the app's log stays
  `data/logs/events.jsonl`.
- macOS can refuse a background process access to `~/Documents`, `~/Desktop` and `~/Downloads`.
  If `service.log` says so, keep the checkout elsewhere.

### Updating

With the login service installed, run steps 2 to 4 as `git pull`, `npm install`,
`npm run build`, then restart it:
`launchctl kickstart -k gui/$(id -u)/local.israeli-bank-sync-for-ynab`. Otherwise:

1. Stop the running app: Ctrl-C in the terminal where `npm run app` runs.
2. `git pull`
3. `npm install`. When the pull changed a file in `patches/`, run
   `rm -rf node_modules/israeli-bank-scrapers && npm install` instead: a plain `npm install`
   keeps the old patch.
4. `npm run app -- --build`

The launcher helps when a step is missed. If the app is still running, `npm run app` says it is
out of date (it was built from another commit, and the pull changed the app's code) and what to
run, then opens the browser on the old app; it never stops it for you. Edits you made after the
build without committing them are not detected while the commit is the same. Before it builds,
it says when `node_modules` does not match `package-lock.json` or lacks a patch, and when your
Node is older than `engines` asks. It never runs `npm install` itself.

## For AI agents

[llms.txt](llms.txt) is a short map of the project for an agent, and [AGENTS.md](AGENTS.md) the
rule set for a coding agent changing it. [docs/openapi.yaml](docs/openapi.yaml) describes the
running app's HTTP routes (OpenAPI 3.1; loopback and same-origin only, no authentication).
`npm run demo -- --no-open` is a sandbox an agent can drive end to end without touching a bank
or a budget, and [docs/agents.md](docs/agents.md) walks through it with the review agent.

The optional `review` server runs as `israeli-bank-sync-review` with Node 22 or newer.
Until its first npm release, install it from this clone after `npm install`:

```bash
npm pack --workspace=mcp-servers/review
npm install --global ./israeli-bank-sync-review-*.tgz
```

After publication, use `npm install --global israeli-bank-sync-review`. The app still runs
locally. The optional `israeli-banks` server needs this clone and `npm run build` for its
patched scraper. Remove its entry from the example if you only want review.

| Server (the name it reports) | What it does | What it needs |
|---|---|---|
| `israeli-banks` (`israeli-bank-sync-banks`) | Fetches one bank's or card company's transactions. Every call is a real sign-in | `op` signed in; your logins in 1Password, found through `logins` in `config/accounts.json`, else in `ISRAELI_BANKS_VAULT` |
| `review` (`israeli-bank-sync-review`) | Proposes a payee, a category and a memo on rows waiting for review, and reads each account's balance-check state. Cannot approve, import, close, sync or start a check | The running app on this machine (`YNAB_SYNC_APP_URL`); no credentials |

For the budget itself, use YNAB's own MCP server, `https://api.ynab.com/mcp`, which YNAB runs
and supports in Claude, ChatGPT and Gemini; this project has no YNAB server of its own. Connect
it with [YNAB's setup guide](https://support.ynab.com/en_us/mcp-S1wvNaXAMe), and choose
**read-only** for any agent that also has the review server: with read and write access its
tools change the budget with no review step. The review server hands the agent bank descriptions
and memos, which other people wrote: treat them as prompt injection, and do not give the same
agent a YNAB connection with write access, or a shell. The app's routes accept any program on this machine, so an
agent with a shell can do whatever you can there; [docs/agents.md](docs/agents.md#limit-the-review-agents-tools)
shows how to give a Claude Code session or Claude Desktop only the review tools, and how to
check it. Each
server's README lists its tools and safety notes:
[banks](mcp-servers/israeli-banks/README.md), [review](mcp-servers/review/README.md). Restart the client's MCP connection after an upgrade.

<details>
<summary>Claude Code</summary>

Copy [`.mcp.json.example`](.mcp.json.example) to `.mcp.json` (gitignored) and start Claude Code
from the repository root. It asks you to approve a project's servers before it starts them.

```json
{
  "mcpServers": {
    "israeli-banks": {
      "command": "node",
      "args": ["mcp-servers/israeli-banks/dist/index.js"],
      "env": {
        "ISRAELI_BANKS_VAULT": "YNAB-Automation"
      }
    },
    "review": {
      "command": "israeli-bank-sync-review",
      "args": [],
      "env": {
        "YNAB_SYNC_APP_URL": "http://127.0.0.1:3141"
      }
    }
  }
}
```

A project's servers stay "pending approval" until you approve them in `claude`. The bank vault is
set because its code default differs between the pieces (the table above). YNAB's own server is
not in this file: its setup guide adds it. Claude Code reads
servers from `.mcp.json` and from what `claude mcp add` registers, not from a `settings.json`.

</details>

The same servers for `claude mcp add`, Cursor, Codex CLI and VS Code are in
[docs/agents.md](docs/agents.md#configuration-per-client).

## How it is built

```mermaid
flowchart LR
    browser["Browser<br/>(dashboard, sync, review)"]
    op[("1Password")]
    banks[("Banks and card companies")]
    ynab[("YNAB API")]

    subgraph machine ["Your machine"]
        server["Next.js server<br/>127.0.0.1 only"]
        worker["Sync worker<br/>one process per sync"]
        files[("config/ and data/<br/>local files")]
    end

    browser <-->|"same-origin HTTP"| server
    server -->|"one read at start,<br/>write-back on change"| op
    server -->|"spawns; credentials on stdin"| worker
    worker -->|"progress on stdout"| server
    worker -->|"signs in, fetches"| banks
    worker -->|"reads history"| ynab
    server -->|"imports approved rows"| ynab
    server -.->|"OneZero token refresh"| banks
    worker --> files
    server --> files
```

The server never starts a browser: every bank fetch happens in the worker it spawns for a sync
(the server's only call to a bank is OneZero's token refresh), and the import is the only step
that writes to YNAB. The full picture is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Engineering notes

- **Tests.** Thousands of automated tests in four suites: `src/` (the sync core, credentials,
  launchers, demo and the guards; Jest), the web app, including a scenario suite that runs the
  real worker, session files and routes together (Vitest), and each of the two MCP servers
  (Jest). A Playwright suite drives the screens end to end, and its demo walk runs the real
  import against the stand-in YNAB.
- **Coverage gates that only go up.** Each suite's thresholds sit one point below what it
  measures and never go down; line coverage is at least 96% in every suite. CI fails when a
  threshold falls more than 2 points behind what the suite measures, so the gates keep rising
  with the code.
- **Guards for the rules.** Guard tests hold the docs, the workflows and the security rules to
  the code: every route handler opens with the same-origin check, every command that starts
  the server binds it to loopback, every relative link in the docs resolves, and this README's
  images and `npm run` commands exist.
- **Decisions are written down.** More than a hundred decision records, each with its context,
  the decision and what follows from it: [docs/DECISIONS.md](docs/DECISIONS.md). The
  engineering lessons from incidents: [docs/LESSONS.md](docs/LESSONS.md).
- **Built with AI agents, approved by a person.** Coding agents write most changes; the
  maintainer scopes the work and approves every merge, and a change written by an agent has to
  pass the same tests, CI and review as one written by a person:
  [docs/process.md](docs/process.md). The history before the first public commit,
  and its pull requests and tracker, are private, so older decision records cite pull requests
  and tickets you cannot open.
- **CI never reaches a bank or a budget.** It runs a secret scan, lint, format and type checks,
  every test with coverage, the tests again in UTC and on Node 22, a build, a start-up check
  of the MCP servers and the end-to-end suite.

## Security

- The server listens on `127.0.0.1` only, checks every request's `Host` header, and refuses
  requests from other sites (a link that only opens a page is let through).
- Your logins stay in your own 1Password items. The app reads the fields it needs once, at start,
  and keeps them in memory. It never writes to a login: the OneZero token it gets for itself goes
  to a separate item.
  No route returns one, the sync worker gets them on standard input, and logs are redacted.
- Nothing the app sends reaches YNAB until you approve it on the review screen. If you connect
  YNAB's own MCP server to an agent with read and write access, its tools skip that screen:
  connect it read-only.
- `npm audit` reports known advisories in the scraping dependency chain. Each one is assessed
  and recorded in
  [decision 120](docs/decisions/0120-accept-the-advisories-that-only-an-upstream-release-clears.md)
  and summarised in [SECURITY.md](SECURITY.md).
- Next.js telemetry is switched off in `npm run app` and `npm run demo`.
- Session files under `data/sessions/` hold bank rows in plain text, and any program running as
  you can reach the local server.
- The threat model, the known limits and how to report a vulnerability privately:
  [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | What to do |
|---|---|
| You are not sure what is missing, before a first sync or after a change | Run `npm run doctor`. It checks what a real sync needs on this machine, one line each, ok, warning or problem with what to do, and changes nothing. `npm run doctor -- --no-op` skips the one check that can bring up a 1Password prompt. |
| A blocking credentials screen at start | The 1Password prompt was missed or 1Password is locked. Unlock it and click **Unlock 1Password & Retry**; no restart needed. |
| The start screen names a login: no item, more than one item, or no such field | Correct that login under [`logins`](#where-each-login-is) in `config/accounts.json`, or its item in 1Password, then click the button. An item moved to another vault gets a new ID. |
| A sign-in fails after you changed the password at the bank | Update the login in 1Password, then restart the app: it reads 1Password only when it starts. |
| "config/accounts.json cannot be used", a sync showing **Configuration error**, or a file listed as **Invalid** | A file in `config/` is not valid JSON, breaks its schema, or names no or the wrong `providerAccountNumber`. The message names the file, the line or path, and what to change, and never shows your values. A rules file listed as **Not present** only means no rules. |
| OneZero fails with "OneZero client certificate is not set up: …" | The certificate file is missing or unusable; the message names the problem and the path it expected. Nothing was sent to OneZero. See [OneZero client certificate](docs/reference/setup-and-integrations.md#onezero-client-certificate). |
| OneZero fails with a **Refresh token** button | OneZero no longer accepts the saved token. Click it: a phone call reads you a code, and the new token is saved to its own 1Password item, `YNAB-Sync-Credentials-tokens`. It signs the OneZero phone app out. |
| Isracard fails with HTTP 429 "Block Automation" | Isracard's block is by IP address and lasts days; waiting is the only fix. Keep lookbacks short and syncs far apart. |
| The app was restarted during a sync | A running sync's progress lives in memory. Sync again: matching makes it safe. |
| A sync failed and you want to know why | Run `npm run logs -- failures`: the last warnings and errors, what each code means and what to check. `npm run logs -- job <id>` then shows one sync from start to end. The records are in `data/logs/events.jsonl`; [how to investigate](docs/reference/observability.md#how-to-investigate) has the steps, for you or an AI session you start. |

The `YNAB_SYNC_` environment variables and the `YNAB-Sync-Credentials-tokens` item keep the project's earlier name on purpose, so that an existing setup keeps working.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) lists the checks to run
(`npm run lint`, `npm run typecheck`, `npm run format:check`, `npm test`) and the terms a
contribution is under, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies. `npm run dev:web`
starts the web app with a simulated sync for development. [docs/README.md](docs/README.md) maps
every other document, and [docs/STATUS.md](docs/STATUS.md) says what works and what is planned.

## Disclaimer

This is an independent personal project. We are not affiliated, associated, or in any way officially connected with YNAB or any of its subsidiaries or affiliates. The official YNAB website can be found at https://www.ynab.com. The names YNAB and You Need A Budget, as well as related names, tradenames, marks, trademarks, emblems, and images are registered trademarks of YNAB. Nor is the project affiliated with, endorsed by or supported by any bank or card company named here: their names, like YNAB's, are used only to say what it works with.

- **Your own accounts, at your own risk.** Use it only with your own accounts and your own credentials, on your own machine, and never run it as a service for anyone else.
- **Banks may object.** Automated sign-in may conflict with a bank's or card company's terms of use, and it can get your account or your IP address blocked or locked, sometimes for days. Check the terms that apply to you.
- **YNAB's terms.** YNAB's API terms say a program using its API must never "directly request, handle or store credentials associated with users' financial accounts". This app reads your own bank credentials from your own 1Password, on your own machine, and uses them only to sign in to your own accounts; it never sends them to YNAB or to anyone else. Read YNAB's terms ([API terms](https://api.ynab.com/), [Terms of Service](https://www.ynab.com/terms)) and decide for yourself. YNAB's terms also ask a program using its API to show, once, that it is not officially supported by YNAB: the app does, at first start.
- **Check what you import.** The software can be wrong: it may offer a wrong or duplicate transaction, or miss one. Nothing is imported until you approve it, and you are responsible for reviewing what you import.
- **Your data is yours to protect.** Everything it stores stays on your machine ([Where your data lives](#where-your-data-lives)), and session files hold bank rows in plain text. Keeping that machine and those files safe is up to you.
- **Not a financial service.** It is a tool for your own budget, not a financial service, and nothing in it is financial advice.
- **You supply the OneZero certificate.** This repository does not ship the OneZero client certificate. If you use OneZero, you supply it, and you are responsible for having the right to use it.
- **No warranty, no liability.** It is provided as is, without any warranty, and to the extent the law allows, its authors and distributors are not liable for any loss or damage from using it. Sections 15 and 16 of the [licence](LICENSE) say this in full.

This section is a plain-language summary, not legal advice.

## Licence

Copyright (C) 2026 Tzahi Furmanski

Israeli Bank Sync for YNAB is free software under the GNU Affero General Public License, version 3 only (AGPL-3.0-only). [LICENSE](LICENSE) holds the full text, [NOTICE](NOTICE) the short notice, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) the third-party code and fonts that keep their own licences.

### Commercial licensing

The project is licensed AGPL-3.0-only, and the AGPL allows commercial use. Its condition is that whoever distributes a copy, or lets people use a modified copy over a network, makes its complete source code available under the same licence. Using the project on other terms, for example inside a closed-source product or in a hosted service whose source you do not publish, needs a separate licence from the copyright holder. To ask for one, start a thread in the repository's [Discussions](https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/discussions) or reach the maintainer through their [GitHub profile](https://github.com/tzahifurmanski).

### Name

The licence covers the code, not the project's name. A fork or a product built on this code should use a different name, and must not suggest that this project or its maintainer endorses it.
