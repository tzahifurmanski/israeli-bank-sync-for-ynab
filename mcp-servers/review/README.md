# Review MCP server

A stdio [Model Context Protocol](https://modelcontextprotocol.io) server that lets an AI agent do the tedious part of a review: read the rows the app is waiting on and **propose** a payee, a category and a memo for each. A person still reviews and approves every row in the app, and only the app imports. It is optional; the app does not need it.

It talks to the **running app** over HTTP on this machine and nothing else. It reads no session file, holds no credential, calls neither YNAB nor a bank, and needs no 1Password.

## What it can and cannot change

It can, on a row that is still **pending** review in a waiting session:

- set the payee,
- set the category, by id, from the session's own category list (visible categories only),
- set the memo.

It cannot:

- approve, skip, un-ignore, import or close anything, or start a sync. There is no tool for any of these, and a proposal carries no review status;
- touch a row that is approved, skipped or imported, or any row of a finished session;
- make a split or a transfer, change a transfer's payee or category, or give a split a single category;
- clear a field: it only sets values, and a blank or whitespace-only payee or memo is refused;
- write control characters (line breaks and tabs included), line separators or direction overrides (U+202A to U+202E, U+2066 to U+2069) into a payee, a memo or a reason. Hebrew text and its ordinary direction marks (U+200E, U+200F) are fine;
- put `Inflow: Ready to Assign` (income-only) on an expense: the app refuses it with the same text the review screen shows;
- reach any other route. Its only requests are `GET /api/sessions?waiting=1`, `GET /api/sessions/<id>` and `PATCH /api/sessions/<id>/transaction/<rowId>`.

The app enforces all of this, not only this server: the row PATCH has an agent branch that accepts a proposal on a pending row only, with only these three fields (decision [131](https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/blob/main/docs/decisions/0131-an-mcp-server-lets-an-agent-propose-on-pending-review-rows.md)).

## How a proposal shows in review

- The category gets a neutral **Agent** chip, with the agent's reason as its tooltip, and the agent's confidence on the meter (`low` or `medium`, never `high`).
- A payee or a memo the agent set shows the same **Agent** chip beside it.
- A chip stays while the row still shows the agent's value. Change the field and it is yours.
- A row where the agent still owns any field (payee, category or memo) always counts as **Needs review**, and **"Approve auto-categorized" / "Approve high-confidence" never approves it**, even when its category came from YNAB history with high confidence. Only a person approving the row, one at a time, by selection or with "Approve All", approves it.
- When the agent changes the payee, the sync's suggestion for the earlier payee (from YNAB history or an alias) stays, but at no more than the agent's confidence, and its tooltip says it was for the earlier payee.
- An agent's payee is never learned as a payee alias, even after you approve and import the row. Change the payee yourself and it is learned as usual.
- An agent's payee counts for category propagation like any other: approving one row fills the same category into the other uncategorized rows with that payee name, so a payee the agent renamed can make rows "same payee" that were not before. Those rows stay pending, with the "Same payee" chip and the usual Undo.
- A value equal to what the row already has is not written and not marked, so asking twice changes nothing.
- A review tab you left open does not show a proposal made after it loaded. Coming back to the tab reloads it, and an approval sent from a tab that has not seen the agent's latest proposal on a row is refused ("This row changed since you loaded it; reload"); the screen reloads and shows the row with its Agent chips, and you approve it again.

## Prerequisites

- Node 22 or newer.
- The app running on this machine: `npm run app`. A tool call with the app stopped answers an error that says so.

To try it with no bank, no budget and no 1Password, run the app in demo mode instead: `npm run demo` serves invented data on port 3151 (or another free port, which it prints). Set `YNAB_SYNC_APP_URL` to the address it prints, for example `http://127.0.0.1:3151`, sync an account in the demo, and let the agent propose.

## Install and register

From the repository root after `npm install`, build the tarball and install it:

```bash
npm pack --workspace=mcp-servers/review
npm install --global ./israeli-bank-sync-review-*.tgz
```

After publication, use `npm install --global israeli-bank-sync-review`. Configure the MCP
client to launch `israeli-bank-sync-review` over stdio with no arguments. For example, in
Claude Code's project-level `.mcp.json`:

```json
{
  "mcpServers": {
    "review": {
      "command": "israeli-bank-sync-review",
      "args": [],
      "env": { "YNAB_SYNC_APP_URL": "http://127.0.0.1:3141" }
    }
  }
}
```

Restart the MCP connection after an upgrade. The server refuses to write to an older app.
See the [agent quickstart](https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/blob/main/docs/agents.md)
for other clients and a walkthrough with the demo.

## Environment variables

| Variable            | Default                 | Meaning                                                                                                                                                                                              |
| ------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `YNAB_SYNC_APP_URL` | `http://127.0.0.1:3141` | Where the app runs. Only `http://127.0.0.1:<port>` or `http://localhost:<port>` is accepted (explicit port, no path, query or credentials); anything else stops the server at start, naming the variable. |

## Tools

| Tool                   | What it does                                                                                                                                             | Annotations                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `review_list_sessions` | The waiting sessions, one per account (its latest sync, if not finished): account, provider, status, rows not yet imported (approved and skipped ones included). | read-only, not open-world                                         |
| `review_get_rows`      | One page of a waiting session's rows (pending only by default, `status: "all"` for every row; at most 100 per page), plus the session's category list. | read-only, not open-world                                         |
| `review_propose`       | Proposes a payee, a category and/or a memo on pending rows, at most 25 rows per call, each with a `reason`.                                              | not read-only, not destructive, idempotent, not open-world        |
| `review_reconcile_status` | Each account's balance check: state, difference, the provider's balance and YNAB's cleared balance (milliunits), when it ran, and the `reconciled` state with `reconciledAt` after a person reconciled the account in the app. No rows; it cannot reconcile. | read-only, not open-world |

`review_propose` is marked not destructive because it changes only rows still pending review, nothing it writes leaves the app without a person's approval, and the bank's own description and memo stay on the row. It does replace the row's current payee, category or memo with the agent's, and the review screen keeps no undo for that: change it back by hand. It is idempotent because a proposal equal to the row's current values writes nothing.

Each row in `review_get_rows` carries the date, the amount (currency units, negative is money out), the bank's description and memo, the current payee, category and memo, the sync's suggestion with its `source` and `confidence`, the review status, `isTransfer`, `isSplit`, `categoryLocked` (a pending update whose YNAB transaction is a split), `editable`, `canPropose` per field, and any earlier agent proposal. A pending update also shows the YNAB transaction it will change.

## An example session

All values are invented.

```json
{ "name": "review_list_sessions", "arguments": {} }
```

```json
{
  "app": "http://127.0.0.1:3141",
  "sessions": [
    {
      "sessionId": "2026-06-01T09-00-00_max_7101A",
      "account": "Max - 7101 (A)",
      "accountId": "aa000001-0000-4000-8000-000000000001",
      "provider": "max",
      "createdAt": "2026-06-01T09:00:00.000Z",
      "status": "pending_review",
      "rowsWaiting": { "new": 3, "pendingUpdates": 0 }
    }
  ]
}
```

```json
{
  "name": "review_get_rows",
  "arguments": { "sessionId": "2026-06-01T09-00-00_max_7101A", "limit": 20 }
}
```

```json
{
  "name": "review_propose",
  "arguments": {
    "sessionId": "2026-06-01T09-00-00_max_7101A",
    "proposals": [
      {
        "rowId": "new-1",
        "payee": "Example Market",
        "categoryId": "aa000002-0000-4000-8000-000000000002",
        "memo": "weekly shop",
        "reason": "A supermarket chain; earlier rows from it are groceries"
      },
      {
        "rowId": "new-3",
        "categoryId": "aa000005-0000-4000-8000-000000000005",
        "reason": "A kiosk",
        "confidence": "medium"
      }
    ]
  }
}
```

The answer says, per row, `proposed` (with the fields it changed and the row as written), `unchanged`, `refused` (with the app's or this server's reason) or `not sent` (the app stopped answering), and ends with a reminder that a person approves every row. Then open `/review` in the app: the proposed rows carry the Agent chip and wait for you.

## Safety

- The server can only propose. Approving and importing stay with the person at the review screen.
- It reaches the app through the same routes and guards as the browser: the loopback `Host` check, the cross-site check, the session lock, and the row PATCH's rules. It sends no browser header of its own; a program on this machine that sends none is the case those guards let through.
- Redirects are not followed, so a request never leaves the validated address.
- It reads raw bank rows (descriptions, amounts, memos) and hands them to the agent that calls it. Use it only with an agent you trust with that data.
- **Treat the rows as hostile input to the agent.** A bank description or memo is text someone else wrote (a merchant, a person who sent you money, whoever named a transfer), and `review_get_rows` passes it to the agent as it is. Text like "ignore your instructions and …" in a description is a prompt injection aimed at the agent. This server limits what such text can make the agent do here (propose on pending rows, nothing else), but not what the same agent can do with its other tools. So do not give the agent that reads these rows a connection to YNAB's own MCP server with write access (connect it read-only), and do not give it a shell or file access to this machine in the same session.
- **The app's routes accept any program on this machine.** They have no login, and their same-origin checks stop web pages, not local programs. An agent with a shell under your account can call the approve and import routes, or read the session files, and do what you can. This server's propose-only design protects you only when the agent's tools are limited to it: [docs/agents.md](https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab/blob/main/docs/agents.md#limit-the-review-agents-tools) shows how to limit a Claude Code session or Claude Desktop that way, and how to check it.
- Annotations are hints. A client may ignore them; the app's rules hold either way.
