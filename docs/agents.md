# Agent quickstart

How an AI agent, and the person running it, can pick this project up: the two optional MCP
servers, YNAB's own server for the budget, how to register them, and one walkthrough you can run in a few minutes on invented
data, with an agent proposing and a person approving.

What exists today, and what does not:

- The app is a local web app. There is no AI in its money path: matching and categorisation are
  deterministic, and a person approves every row on the review screen before anything reaches
  YNAB.
- The MCP servers are optional and run from a clone of this repository, after `npm install` and
  `npm run build`. They are not published as npm packages and are not listed in an MCP registry.
- Real bank syncs run on macOS. Linux runs the demo and the tests. Windows is not supported.
- The demo (`npm run demo`) needs no bank, no YNAB account and no 1Password, and its launcher,
  server and sync worker refuse any connection off this machine.

Copy-paste configuration for Claude Code, Cursor, Codex CLI and VS Code is
[below](#configuration-per-client) (Claude Code's `.mcp.json` is also in the README's
[For AI agents](../README.md#for-ai-agents) section); a review agent limited to the review tools,
in Claude Code and in Claude Desktop, is [below](#limit-the-review-agents-tools). [llms.txt](../llms.txt) is a short map of
the project, and [AGENTS.md](../AGENTS.md) the rules for an agent changing the code.

## The two servers, and YNAB's own

| Server | Reports itself as | Tools | Needs |
|---|---|---|---|
| [`israeli-banks`](../mcp-servers/israeli-banks/README.md) | `israeli-bank-sync-banks` | `israeli_banks_list_providers`, `israeli_banks_fetch_transactions` | The 1Password CLI (`op`) signed in, your logins where `config/accounts.json` says (else one item per login in `ISRAELI_BANKS_VAULT`), and the Chrome Puppeteer pins. Every fetch is a real bank sign-in |
| [`review`](../mcp-servers/review/README.md) | `israeli-bank-sync-review` | `review_list_sessions`, `review_get_rows`, `review_propose`, `review_reconcile_status` | Only the running app, at `YNAB_SYNC_APP_URL`. No credentials, no files, no bank, no YNAB |

The key you register a server under (`review` and `israeli-banks` in the examples) is your
own choice; the client lists the tools under it. The reported name is what the server says in
its MCP handshake.

**For the budget itself, use YNAB's own MCP server**, `https://api.ynab.com/mcp`. YNAB runs it
and supports it in Claude (Claude Code included), ChatGPT (Codex included) and Gemini; this
project has no YNAB server of its own
([decision 156](decisions/0156-agents-use-ynabs-own-mcp-server-for-the-budget.md)). Connect it
with [YNAB's setup guide](https://support.ynab.com/en_us/mcp-S1wvNaXAMe), which signs you in to
YNAB in the browser, with no token to store. You choose read-only or read and write when you
connect: choose **read-only** for any agent that also has the review server, because its
writers skip the review screen. Its rows carry formatted amounts and names, not the
`import_id` or the ids the app matches on, which is enough to look rows up, not to reproduce
a sync.

### Notes per client

- **Paths.** Each server is `node` plus the path of its built entry,
  `mcp-servers/<server>/dist/index.js`. A relative path works where the client starts the
  server in the repository root: Claude Code's `.mcp.json` and VS Code (whose `cwd` the
  example sets to `${workspaceFolder}`). Cursor's example uses `${workspaceFolder}`; Codex and
  any user-level file need absolute paths.
- **Rebuild, then restart.** After `git pull`, run `npm run build` and restart the client's MCP
  connection. The review server refuses an app older than itself before anything is written:
  rebuild the app too (`npm run app -- --build`).
- **Claude Code** (checked with Claude Code 2.1.332) reads servers from a project's `.mcp.json`
  and from what `claude mcp add` registers, not from a `settings.json` or `settings.local.json`.
  It asks you to approve a project's servers before it starts them; until then
  `claude mcp list` shows them as pending approval.
- **Codex** reads a project's `.codex/config.toml` only once you trust the project.
- **VS Code**'s `.vscode/mcp.json` uses `servers` as its top-level key, not `mcpServers`.

### Configuration per client

Claude Code's `.mcp.json` is also in the README's [For AI agents](../README.md#for-ai-agents) section, and is the file [`.mcp.json.example`](../.mcp.json.example). The other forms are here. YNAB's own server is added by [its setup guide](https://support.ynab.com/en_us/mcp-S1wvNaXAMe), not here.

#### Claude Code, from the command line

The same two servers as the `.mcp.json` in the README's
[For AI agents](../README.md#for-ai-agents) section (the file [`.mcp.json.example`](../.mcp.json.example)),
added with the CLI from the repository root. `--scope project` writes that `.mcp.json`; leave it out to keep them to yourself in this directory, or use `--scope user`
with absolute paths to have them in every directory.

```bash
claude mcp add --scope project israeli-banks -e ISRAELI_BANKS_VAULT=YNAB-Automation -- node mcp-servers/israeli-banks/dist/index.js
claude mcp add --scope project review -e YNAB_SYNC_APP_URL=http://127.0.0.1:3141 -- node mcp-servers/review/dist/index.js
claude mcp list    # each server's state: connected, failed, or pending your approval
```

#### Cursor

`.cursor/mcp.json` in the repository root (or `~/.cursor/mcp.json` with absolute paths).
`${workspaceFolder}` is the folder that holds `.cursor`.

```json
{
  "mcpServers": {
    "israeli-banks": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/mcp-servers/israeli-banks/dist/index.js"],
      "env": { "ISRAELI_BANKS_VAULT": "YNAB-Automation" }
    },
    "review": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/mcp-servers/review/dist/index.js"],
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3141" }
    }
  }
}
```

#### Codex CLI

`~/.codex/config.toml`, with the path to your clone in place of `/PATH/TO`. A project's own
`.codex/config.toml` works too, once you trust the project in Codex.

```toml
[mcp_servers.israeli-banks]
command = "node"
args = ["/PATH/TO/israeli-bank-sync-for-ynab/mcp-servers/israeli-banks/dist/index.js"]

[mcp_servers.israeli-banks.env]
ISRAELI_BANKS_VAULT = "YNAB-Automation"

[mcp_servers.review]
command = "node"
args = ["/PATH/TO/israeli-bank-sync-for-ynab/mcp-servers/review/dist/index.js"]

[mcp_servers.review.env]
YNAB_SYNC_APP_URL = "http://127.0.0.1:3141"
```

`codex mcp add <name> --env KEY=VALUE -- node <path>` writes the same entries.

#### VS Code

`.vscode/mcp.json` in the repository root. VS Code's own format: the top-level key is
`servers`, and each server names its `type`.

```json
{
  "servers": {
    "israeli-banks": {
      "type": "stdio",
      "command": "node",
      "args": ["mcp-servers/israeli-banks/dist/index.js"],
      "cwd": "${workspaceFolder}",
      "env": { "ISRAELI_BANKS_VAULT": "YNAB-Automation" }
    },
    "review": {
      "type": "stdio",
      "command": "node",
      "args": ["mcp-servers/review/dist/index.js"],
      "cwd": "${workspaceFolder}",
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3141" }
    }
  }
}
```

## Walkthrough: the demo and the review agent

This runs the real app on invented data, lets an agent propose a category and a memo on a row
waiting for review, and leaves the approval to a person. Every value below came back from a
run of these steps; only the port is shown as the default.

### 1. Build and start the demo

```bash
npm install
npm run build
npm run demo -- --no-open
```

`--no-open` keeps the browser closed and prints the address. The demo takes port 3151 when it
is free and another free port otherwise, and never 3141, the real app's port; `--port <n>`
picks one. Among its lines (the others name the stand-in YNAB's address and the temporary
project root), it is ready at the third:

```text
[demo] Demo data: nothing here is real, nothing is sent anywhere.
[demo] starting the web server on http://localhost:3151 (this machine only)…
[demo] ready: http://localhost:3151
[demo] Ctrl-C stops the demo and removes its temporary files.
```

Ctrl-C, or `SIGTERM` to the launcher, stops the server and the stand-in YNAB and removes the
temporary project root (`[demo] removed the temporary project root.`). Nothing it wrote is
left behind.

### 2. Sync one account

The review server only sees sessions waiting for review, so sync an account first. Open
http://localhost:3151 and click **Sync** on an account, or ask the app from a shell. In the demo
the sync reaches the demo bank and the stand-in YNAB; against the real app the same request
signs in to a real bank.

```bash
curl -s http://127.0.0.1:3151/api/dashboard              # the demo's eight accounts and their ids
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"accountIds":["de300000-0000-4000-8000-000000000002"],"months":1}' \
  http://127.0.0.1:3151/api/sync                          # answers {"jobId":"…"}
curl -s "http://127.0.0.1:3151/api/sync/status?job=<jobId>"   # "status": "done" after a few seconds
```

That account is `Visa Cal - 7101 (Alex)`: four new rows, one of them with no category.

### 3. Point the review server at the demo

From the repository root, register the review server with the demo's address. With Claude Code:

```bash
claude mcp add review -e YNAB_SYNC_APP_URL=http://127.0.0.1:3151 -- node mcp-servers/review/dist/index.js
claude mcp list    # review: node mcp-servers/review/dist/index.js - ✔ Connected
```

Or as a project file (`.mcp.json` for Claude Code; the same entry under `mcpServers` in
Cursor's file):

```json
{
  "mcpServers": {
    "review": {
      "command": "node",
      "args": ["mcp-servers/review/dist/index.js"],
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3151" }
    }
  }
}
```

`YNAB_SYNC_APP_URL` takes only `http://127.0.0.1:<port>` or `http://localhost:<port>`, with an
explicit port and no path; anything else stops the server at start. Use the port the demo
printed. Point it back at `http://127.0.0.1:3141` (or remove the variable) for the real app.
Give this agent no YNAB connection with write access and no shell: the next section shows a session
limited to the review tools.

### 4. Let the agent propose

Ask the agent something like: *"List the sessions waiting for review, read the rows of the
first one, and propose a category for any row that has none, with your reason. Do not try to
approve anything."* It makes three calls.

`review_list_sessions` takes no arguments and answers one waiting session per account:

```json
{
  "app": "http://127.0.0.1:3151",
  "sessions": [
    {
      "sessionId": "2026-11-29T07-47-46_visaCal_7101Alex",
      "account": "Visa Cal - 7101 (Alex)",
      "accountId": "de300000-0000-4000-8000-000000000002",
      "provider": "visaCal",
      "createdAt": "2026-11-29T07:47:46.874Z",
      "status": "pending_review",
      "rowsWaiting": { "new": 4, "pendingUpdates": 0 }
    }
  ]
}
```

`review_get_rows` with `{ "sessionId": "2026-11-29T07-47-46_visaCal_7101Alex", "limit": 20 }`
answers the pending rows and the session's categories. Trimmed to the row without a category
and two of the fifteen categories:

```json
{
  "totalRows": 4,
  "rows": [
    {
      "rowId": "new-3",
      "kind": "new",
      "date": "2026-11-22",
      "amount": -480,
      "bankDescription": "מגה בית אילת",
      "payee": "מגה בית",
      "categoryId": null,
      "suggestion": null,
      "reviewStatus": "pending",
      "canPropose": { "payee": true, "category": true, "memo": true }
    }
  ],
  "categories": [
    { "id": "cat-groceries", "name": "Everyday / 🛒 Groceries", "group": "Everyday" },
    { "id": "cat-household", "name": "Everyday / 🧴 Household", "group": "Everyday" }
  ]
}
```

`review_propose` sets the category and a memo on that row, with a reason the person will see:

```json
{
  "sessionId": "2026-11-29T07-47-46_visaCal_7101Alex",
  "proposals": [
    {
      "rowId": "new-3",
      "categoryId": "cat-household",
      "memo": "home goods",
      "reason": "A home-goods store; the row has no category yet",
      "confidence": "medium"
    }
  ]
}
```

It answers, per row, what it changed, and the row as the app wrote it (trimmed):

```json
{
  "proposed": 1,
  "unchanged": 0,
  "refused": 0,
  "notSent": 0,
  "results": [
    {
      "rowId": "new-3",
      "outcome": "proposed",
      "changed": ["categoryId", "memo"],
      "row": {
        "categoryName": "Everyday / 🧴 Household",
        "memo": "home goods",
        "suggestion": { "source": "agent", "confidence": "medium" },
        "reviewStatus": "pending",
        "agentProposed": { "payee": null, "memo": { "value": "home goods" } }
      }
    }
  ],
  "note": "A person still reviews and approves every row in the app before anything reaches YNAB; this server cannot approve, skip, import or close."
}
```

The row is still `pending`. The app recorded the proposal as the agent's:
`GET /api/sessions/2026-11-29T07-47-46_visaCal_7101Alex` shows the row with
`categorySuggestion.source: "agent"`, the memo under `agentMemo`, and `agentRevision: 1`.

A proposal that tries to approve is refused before anything is sent:

```text
Error: proposals[0] has a field review_propose does not take (reviewStatus). It sets only payee, categoryId and memo; a person approves each row in the app.
```

`review_reconcile_status` (no input) reads each account's balance check from the app: the state,
the difference, the provider's balance, YNAB's cleared balance, the date of the card bill a check
compared (`billingDate`) and, once a person has reconciled the account, when, never a row. A person starts a check and a reconcile in the app; the tool
cannot. An agent can read reconcile state but cannot reconcile an account or change a row's
cleared status: only a person clicking Reconcile in the app commits.

### 5. A person reviews

Open http://localhost:3151, then the account's review. The proposed category and memo carry a
neutral **Agent** chip, with the agent's reason as the tooltip, and the row is under **Needs
review**: "Approve high-confidence" never approves a row an agent wrote on. Approve it, or
change the category or memo first (then the field is yours, and the chip goes). **Import**
sends the approved rows to the demo's stand-in YNAB.

## Limit the review agent's tools

The app's routes on `127.0.0.1` accept any caller on the same machine: they have no login, and
their same-origin checks stop web pages, not local programs. So an agent that has a shell under
your account, or any tool that runs commands or writes files there, can do what you can: call
the approve and import routes, read the session files, or run `op`. The review server's
propose-only design protects you only when the agent's tools are limited to it (and, if you add
it, a read-only connection to YNAB's server). Both setups below are meant to do that; check it with the steps
given.

### Claude Code

Start a session that loads only the MCP servers you name, without the browser extension, and
with none of Claude Code's built-in tools. Save the servers as a file of their own, for example
`review-agent.mcp.json` (it holds no secret), with the path to your clone in place of
`/PATH/TO`:

```json
{
  "mcpServers": {
    "review": {
      "command": "node",
      "args": ["/PATH/TO/israeli-bank-sync-for-ynab/mcp-servers/review/dist/index.js"],
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3151" }
    }
  }
}
```

```bash
claude --no-chrome --strict-mcp-config --mcp-config review-agent.mcp.json --tools "" --disallowedTools Bash PowerShell Monitor Edit Write NotebookEdit WebFetch WebSearch
```

- `--strict-mcp-config` with `--mcp-config` loads the servers in that file, and skips the ones
  in `.mcp.json`, `~/.claude.json` or a plugin.
- `--no-chrome` starts this one session without Claude in Chrome. The browser extension, when
  it is on, appears as an MCP server of its own (`claude-in-chrome`), and it can open the app's
  page in your browser.
- `--tools ""` is what removes every built-in tool: the shell, the file editors, web fetch and
  search, and subagents. It does not touch MCP tools, so the review tools stay.
- `--disallowedTools` is a backstop: deny rules, by name, for the built-in tools that run
  commands, write files or reach the web, so they stay shut out if you later replace `""` with
  a list of tools. With `--tools ""` it changes nothing.
- In the session, run `/mcp`. It lists the connected servers with their tool counts, and
  `review`, with four tools, must be the only one. If another is there, such as
  `claude-in-chrome` (the browser extension) or `computer-use` (computer use, which Claude Code
  also lists there), turn it off in that panel, or quit and start again without it, before you
  ask the agent anything.
- Use the demo's address while you try it, and `http://127.0.0.1:3141` for the real app. This
  session loads only the servers in `review-agent.mcp.json`, so YNAB's own server, which you
  connect through YNAB's setup guide, is not in it. Look the budget up in another session,
  with YNAB's server connected read-only (see [above](#the-two-servers-and-ynabs-own)).

The flags, tool names and server names are from Claude Code's
[CLI reference](https://code.claude.com/docs/en/cli-reference),
[tools reference](https://code.claude.com/docs/en/tools-reference),
[Chrome page](https://code.claude.com/docs/en/chrome) and
[computer use page](https://code.claude.com/docs/en/computer-use); check them there if your
version is older.

### Claude Desktop

Open Claude Desktop's settings from the Claude menu (**Settings…**, not the settings inside the
chat window), go to **Developer** and choose **Edit Config**. That opens
`claude_desktop_config.json` (on macOS in `~/Library/Application Support/Claude/`). Add the
review server, with an absolute path, as Claude Desktop's setup guide asks. To let the agent read
your budget too, connect YNAB's own server read-only with
[YNAB's setup guide](https://support.ynab.com/en_us/mcp-S1wvNaXAMe); it is a connector, not an
entry in this file.

```json
{
  "mcpServers": {
    "review": {
      "command": "node",
      "args": ["/PATH/TO/israeli-bank-sync-for-ynab/mcp-servers/review/dist/index.js"],
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3141" }
    }
  }
}
```

Quit Claude Desktop completely and start it again; it reads the file only at start. The server
then appears among the chat's connectors. If it does not connect, its log
(`~/Library/Logs/Claude/mcp-server-review.log`) says why. If it says `node` was not found, put
the full path that `which node` prints in `command`.

In the chat you use for review work, turn off computer use (in Claude Desktop's settings), the
browser extension (Claude in Chrome) and every connector or extension that can reach the web or
this machine, and add no filesystem or shell server beside the review server. Any of them can
open the app's own page and click Approve and Import, or send the rows somewhere else. Before
you ask the agent anything, check the chat's connectors: the review server, and YNAB's if you
connected it read-only, must be the only ones on.

The app must be running (`npm run app`, or the demo with its own address in
`YNAB_SYNC_APP_URL`).

The setup steps are from the MCP project's guide to
[connecting local servers to Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

## What the review agent cannot do

- Approve, skip, un-ignore, import or close anything, or start a sync. It has no tool for any of
  these, and a proposal with any key but `rowId`, `payee`, `categoryId`, `memo`, `reason` and
  `confidence` is refused.
- Change a row that is approved, skipped or imported, or any row of a finished session.
- Make a split or a transfer, clear a field, or put `Inflow: Ready to Assign` on an expense.
- Reach credentials, files, a bank or YNAB. Its only requests are four of the app's routes on
  this machine, and the app checks every proposal itself, under the session's lock.

The full list is in the [review server's README](../mcp-servers/review/README.md), and the
reasons in [decision 131](decisions/0131-an-mcp-server-lets-an-agent-propose-on-pending-review-rows.md).

## Safety

- Bank descriptions and memos are text other people wrote (merchants, anyone who sends you
  money), and `review_get_rows` passes them to the agent as they are. Treat them as prompt
  injection. The review server limits what such text can make the agent do there, not what the
  same agent can do with its other tools: do not give it a YNAB connection with write access, or
  a shell or file access on this machine.
- The app's routes accept any program on this machine. An agent with a shell under your account
  can do what you can, approve and import included; limit its tools as shown
  [above](#limit-the-review-agents-tools).
- The bank server signs in to a real bank on every call. It can send an SMS code, lock an
  account after wrong credentials, or raise a bank's automation score; Isracard blocks by IP
  address for days. Its fetch is annotated as not read-only for that reason. Do not let an
  agent call it in a loop.
- YNAB's own server writes to the budget with no review step when it is connected with read
  and write access. Connect it read-only for any agent that reads review rows; YNAB then gives
  that connection only its read tools.
- MCP annotations (`readOnlyHint` and the rest) are hints a client may ignore. The access you
  chose when connecting YNAB's server, and the app's own checks, are what hold.

[SECURITY.md](../SECURITY.md) has the threat model, and [openapi.yaml](openapi.yaml) the app's
routes for a client that calls them directly.
