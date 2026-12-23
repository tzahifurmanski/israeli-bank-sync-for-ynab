# Israeli banks MCP server

A stdio [Model Context Protocol](https://modelcontextprotocol.io) server that fetches transactions from Israeli banks and credit card companies with `israeli-bank-scrapers`. It is an optional part of this repository; the standalone app runs the same scraper through its own worker and does not use this server. It reads from the bank only and never writes to a bank or to YNAB.

It offers every provider the library knows (seventeen), because it calls the library directly. The standalone app syncs only six of them (Bank Hapoalim, OneZero, Max, Visa Cal, Isracard and Amex; the main [README](../../README.md#supported-providers) lists the rest as not supported). A provider this server can fetch from is not one the app supports.

## Prerequisites

- Node 22 or newer, and this repository installed (`npm install`, which applies the scraper patch), plus the Chrome that Puppeteer pins (see the main [README](../../README.md)).
- The [1Password CLI](https://developer.1password.com/docs/cli/) (`op`), signed in.
- Your bank logins in 1Password. The server runs `op read op://<vault>/<item>/<field>` for each field the provider needs, on every fetch, and stores nothing.
  - `logins` in this repository's `config/accounts.json` says which vault, item and field names each login has, the same map the app uses ([where each login is](../../README.md#where-each-login-is)). It is read again on every fetch. One that cannot be used fails the fetch, because reading another item instead could use an old password.
  - A login with no entry is the item of its own name in the vault `ISRAELI_BANKS_VAULT`: the provider's default name (`Hapoalim`, `CAL` for Visa Cal, `Max`, `Isracard`, `OneZero`, and so on) unless the call passes `itemName`.
  - The fields per provider come from `israeli_banks_list_providers`. Examples: `userCode` and `password` (Hapoalim); `username` and `password` (Max, Visa Cal); `id`, `card6Digits` and `password` (Isracard, Amex); `email` and `password` (OneZero).
  - OneZero also needs a sign-in token, `otpLongTermToken`. The server uses the one the app saved: sync OneZero in the app once and click "Refresh token". If the app saved none, a OneZero login with no `logins` entry may hold the token in its own `otpLongTermToken` field.
- OneZero only: the client certificate file described in [docs/reference/setup-and-integrations.md](../../docs/reference/setup-and-integrations.md#onezero-client-certificate).

## Build and register

```bash
npm run build --workspace=mcp-servers/israeli-banks    # or `npm run build` for everything
```

Register it by copying the `israeli-banks` entry of [`.mcp.json.example`](../../.mcp.json.example) into a project-level `.mcp.json`. The main [README](../../README.md#for-ai-agents) has the same entry for Claude Code, Cursor, Codex CLI and VS Code. Restart the MCP connection after every rebuild.

## Environment variables

| Variable                       | Default   | Meaning                                                                                  |
| ------------------------------ | --------- | ---------------------------------------------------------------------------------------- |
| `ISRAELI_BANKS_VAULT`          | `Finance` | 1Password vault of a login that has no `vault` under `logins`. This project's example sets `YNAB-Automation`. |
| `YNAB_SYNC_OP_VAULT`, `YNAB_SYNC_OP_ITEM` | `YNAB-Automation`, `YNAB-Sync-Credentials` | Where the app keeps its OneZero token (`<item>-tokens`). Set them only if you set them for the app. |
| `ISRAELI_BANKS_SHOW_BROWSER`   | `false`   | `true` shows the browser window for every provider (needed to type an SMS code, for example Hapoalim's first login). |
| `YNAB_SYNC_ONEZERO_CLIENT_PEM` | `<repo>/config/onezero-client.pem` | Path of OneZero's client certificate file. Read only by a OneZero fetch. |

There is no switch that turns the fetch off: register the server only for an agent you mean to let sign in to your banks. It never writes to YNAB; for the budget, an agent uses YNAB's own MCP server ([docs/agents.md](../../docs/agents.md#the-two-servers-and-ynabs-own)).

## Tools

| Tool                               | What it does                                                                       | Annotations                                |
| ---------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| `israeli_banks_list_providers`     | List every provider the scraper library knows and the 1Password fields each needs. | read-only, closed-world                    |
| `israeli_banks_fetch_transactions` | Sign in to one provider and return its transactions.                               | not read-only, not destructive, open-world |

`israeli_banks_fetch_transactions` is marked not read-only because each call is a real sign-in, and a sign-in acts on the account: it can send an SMS code, lock the account after a rejected sign-in, or get this machine's address blocked (see Safety). A client that asks before a tool with effects, or lets only read-only tools run unattended, treats it accordingly. It is not destructive, because it changes no transaction or setting at the bank, and open-world, because it signs in to a live bank site. The reasons are in [decision 148](../../docs/decisions/0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md).

Arguments of the fetch tool: `provider` and `startDate` are required; `endDate` and `itemName` are optional. Dates are strict `YYYY-MM-DD` Israel calendar dates, and `endDate` is inclusive (the end of that day). `itemName` selects another login at the same provider, by its key under `logins` or its item's name; it is validated against a safe-name pattern.

## Example calls

All values are invented.

```json
{ "name": "israeli_banks_list_providers", "arguments": {} }
```

```json
{
  "name": "israeli_banks_fetch_transactions",
  "arguments": {
    "provider": "max",
    "startDate": "2026-01-01",
    "endDate": "2026-01-31"
  }
}
```

```json
{
  "name": "israeli_banks_fetch_transactions",
  "arguments": {
    "provider": "visaCal",
    "startDate": "2026-01-01",
    "itemName": "Visa-Alex"
  }
}
```

The result is JSON text: `accountCount` and, per account, `accountNumber` (for example `7101`), `balance`, `transactionCount` and `transactions`. A failure comes back as an `isError` result with the error text and its type.

## Safety

- Every call to `israeli_banks_fetch_transactions` is a real sign-in to a real bank. It can send an SMS code, lock an account after wrong credentials, or raise a bot score.
- Isracard and Amex block automation by IP address, and the block lasts days. Do not retry in a loop, and do not run two sign-ins to the same bank at once.
- Hapoalim sends an SMS on a first login from a new device. OneZero uses one phone sign-in per account.
- The tool hands raw bank rows, with merchant names and amounts, to the agent that calls it.
- Dates are strict `YYYY-MM-DD`, Israel wall-clock time, with the end date inclusive. Anything else is rejected before a sign-in starts.
- Never run it from a test. The tests use a stub client and mocks.
