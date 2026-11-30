# YNAB MCP server

A stdio [Model Context Protocol](https://modelcontextprotocol.io) server over the YNAB API: six read tools and two tools that write transactions. It is read-only unless you turn writes on. It is an optional part of this repository. The standalone app does not use it, and the app's review screen is not in front of it.

## Prerequisites

- Node 22 or newer, and this repository installed (`npm install`).
- The [1Password CLI](https://developer.1password.com/docs/cli/) (`op`), signed in. The server runs `op read <ref>` once, on the first tool call, and keeps the token in memory. Restart the server after the token changes.
- A YNAB personal access token stored in 1Password. The reference is `YNAB_TOKEN_REF`.

## Build and register

```bash
npm run build --workspace=mcp-servers/ynab     # or `npm run build` for everything
```

Register it by copying the `ynab` entry of [`.mcp.json.example`](../../.mcp.json.example) into a project-level `.mcp.json` (relative paths, writes locked off). The main [README](../../README.md#for-ai-agents) has the same entry for Claude Code, Cursor, Codex CLI and VS Code. Restart the MCP connection after every rebuild.

## Environment variables

| Variable                | Default                                        | Meaning                                                                                                            |
| ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `YNAB_TOKEN_REF`        | `op://YNAB-Automation/ynab_api_token/password` | 1Password reference of the YNAB token, `op://<vault>/<item>/<field>`.                                              |
| `YNAB_MCP_ALLOW_WRITES` | unset (writes off)                             | Exactly `1` turns the two writers on. `true`, `yes`, `0` and empty leave them off.                                 |
| `YNAB_MCP_READ_ONLY`    | unset                                          | Exactly `1` keeps the writers off even with `YNAB_MCP_ALLOW_WRITES=1`: read-only wins. Any other value is ignored. |

## Read-only by default

The server lists and runs `ynab_create_transactions` and `ynab_update_transaction` only when `YNAB_MCP_ALLOW_WRITES` is exactly `1` and `YNAB_MCP_READ_ONLY` is not exactly `1`:

| `YNAB_MCP_ALLOW_WRITES`    | `YNAB_MCP_READ_ONLY` | The two writers     |
| -------------------------- | -------------------- | ------------------- |
| unset                      | unset                | off (the default)   |
| `1`                        | unset                | on                  |
| `true` or anything but `1` | unset                | off                 |
| `1`                        | `1`                  | off: read-only wins |

With writes off, the six read tools are all that `tools/list` returns, and a direct `tools/call` for a writer returns an `isError` result without any request to YNAB. Its text names what turns writes on:

```text
Error: ynab_create_transactions is disabled: this server is read-only unless YNAB_MCP_ALLOW_WRITES=1 is set in its environment. Set it and restart the server to allow writes; they reach the budget with no review step.
```

When `YNAB_MCP_READ_ONLY=1` is what keeps them off:

```text
Error: ynab_create_transactions is disabled: YNAB_MCP_READ_ONLY=1 keeps this server read-only, even with YNAB_MCP_ALLOW_WRITES=1. To allow writes, remove YNAB_MCP_READ_ONLY, set YNAB_MCP_ALLOW_WRITES=1 and restart the server.
```

The variables are read once at start-up: change them and restart the server. The example configurations also set `YNAB_MCP_READ_ONLY=1`, because each one registers the review server too, whose rows carry text other people wrote: the lock keeps writes off even if a client passes its own environment on to the server and that environment sets `YNAB_MCP_ALLOW_WRITES=1`. To let an agent write, remove `YNAB_MCP_READ_ONLY` and set `YNAB_MCP_ALLOW_WRITES=1` in that server's entry, for an agent that does not read review rows.

## Tools

| Tool                          | What it does                                                     | Annotations                                                    |
| ----------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------- |
| `ynab_get_budgets`            | List the user's budgets.                                         | read-only, open-world                                          |
| `ynab_get_accounts`           | List the accounts of a budget.                                   | read-only, open-world                                          |
| `ynab_get_categories`         | List the categories of a budget.                                 | read-only, open-world                                          |
| `ynab_get_transactions`       | List transactions, optionally by account and `sinceDate`.        | read-only, open-world                                          |
| `ynab_get_payees`             | List the payees of a budget.                                     | read-only, open-world                                          |
| `ynab_get_payee_transactions` | List the transactions of one payee.                              | read-only, open-world                                          |
| `ynab_create_transactions`    | Create transactions. WRITES to the real budget.                  | not read-only, not destructive (additive), not idempotent, open-world |
| `ynab_update_transaction`     | Overwrite fields of one existing transaction. WRITES.            | not read-only, destructive, idempotent, open-world             |

Annotation meanings follow the MCP specification: `destructiveHint: false` means additive only. `ynab_create_transactions` is marked not idempotent because `import_id` is optional: a repeated call with an `import_id` that YNAB already holds creates nothing new (YNAB lists it in `duplicate_import_ids`, and it keeps doing so after the transaction is deleted), but a call without one creates a duplicate. `ynab_update_transaction` overwrites the fields it is given (amount, category, splits) and YNAB keeps no earlier value, so it is destructive; sending the same fields again changes nothing more, so it is idempotent. Only `date`, `amount`, `payee_id`, `payee_name`, `category_id`, `memo`, `cleared`, `approved`, `flag_color` and `subtransactions` are forwarded; `import_id` and `account_id` are dropped. Amounts are milliunits (1000 = 1 currency unit, negative = outflow).

## Example calls

All values are invented. `budgetId` accepts `last-used`.

```json
{ "name": "ynab_get_accounts", "arguments": { "budgetId": "last-used" } }
```

```json
{
  "name": "ynab_get_transactions",
  "arguments": {
    "budgetId": "last-used",
    "accountId": "aa000001-0000-4000-8000-000000000001",
    "sinceDate": "2026-01-01"
  }
}
```

```json
{
  "name": "ynab_get_payee_transactions",
  "arguments": {
    "budgetId": "last-used",
    "payeeId": "aa000003-0000-4000-8000-000000000003",
    "sinceDate": "2026-01-01"
  }
}
```

`ynab_get_budgets` takes `{}`; `ynab_get_categories` and `ynab_get_payees` take `{ "budgetId": "last-used" }`.

The two writers below run only with writes on (`YNAB_MCP_ALLOW_WRITES=1`, see above).

```json
{
  "name": "ynab_create_transactions",
  "arguments": {
    "budgetId": "last-used",
    "transactions": [
      {
        "account_id": "aa000001-0000-4000-8000-000000000001",
        "date": "2026-01-15",
        "amount": -45900,
        "payee_name": "Example Market",
        "category_id": "aa000002-0000-4000-8000-000000000002",
        "memo": "card 7101",
        "import_id": "ys:max:260115.0001.45900"
      }
    ]
  }
}
```

```json
{
  "name": "ynab_update_transaction",
  "arguments": {
    "budgetId": "last-used",
    "transactionId": "aa000004-0000-4000-8000-000000000004",
    "transaction": { "memo": "split with Sam", "approved": true }
  }
}
```

## Safety

- `ynab_create_transactions` and `ynab_update_transaction` write to the real budget. In the app, a person reviews and approves every row first; these tools have no such step.
- The writers are only as safe as the agent that calls them. Leave them off (the default) unless you want the agent to write, and never turn them on for an agent that reads review rows or bank text.
- Annotations are hints. A client should not rely on them to stay safe; with writes off the server neither lists nor runs the writers, whatever the client does with the hints.
- The YNAB token is read through `op` with an argument list, never a shell string, and is never returned by a tool.
