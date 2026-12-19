# 123. Annotate every MCP tool and let the YNAB server run read-only

- **Status:** Amended by [#148](0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md), [#156](0156-agents-use-ynabs-own-mcp-server-for-the-budget.md)
- **Date:** 2026-11-27
- **Area:** Credentials and security
- **Since then:** The YNAB server is read-only by default: its writers run only with `YNAB_MCP_ALLOW_WRITES=1`, and `YNAB_MCP_READ_ONLY=1` keeps them off even then. `israeli_banks_fetch_transactions` is annotated not read-only, because each call is a real sign-in ([#148](0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md)). The YNAB server, and with it the read-only switch, was later removed; the annotations still hold for the bank and review servers ([#156](0156-agents-use-ynabs-own-mcp-server-for-the-budget.md)).

**Context.** YNA-191. The repository is meant to be easy for AI coding agents and AI clients to work with. The two optional MCP servers listed their tools with a name, a description and a schema, and nothing else, so a client could not tell a getter from a tool that writes to the budget, or that the bank fetch signs in to a real bank. The YNAB server's two writing tools bypass the app's review screen, and the only way to keep an agent from calling them was not to register the server.

**Decision.**
- Every tool of both servers carries MCP `annotations`, using the field names of the pinned SDK's `ToolAnnotationsSchema` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`; `@modelcontextprotocol/sdk` 1.32.2, `types.js`). The six YNAB getters and `israeli_banks_list_providers` are read-only. `israeli_banks_fetch_transactions` is read-only (nothing changes at the bank) and open-world, and its description says each call is a real sign-in.
- `ynab_create_transactions`: not read-only, `destructiveHint: false` (it only adds), `idempotentHint: false`. A repeated call with an `import_id` YNAB already holds adds nothing, but `import_id` is optional, and the hint is one value for the tool, so the honest value is false. `ynab_update_transaction`: not read-only, `destructiveHint: true` (it overwrites amount, category and splits, and YNAB keeps no earlier value), `idempotentHint: true`.
- Each writing tool's description says it writes to the real budget and that the app's human review step does not exist here.
- `YNAB_MCP_READ_ONLY` set to exactly `1` makes the YNAB server list only the read tools (`listTools`) and answer a call to a writer with an `isError` result before any client method runs (`handleToolCall` with `{ readOnly: true }`). Any other value, including `true`, `yes` and empty, leaves it off. A tool counts as a writer unless it is annotated `readOnlyHint: true` (`isWritingTool`), so a new tool without annotations is hidden in read-only mode. The mode is read once in `index.ts`, which stays a thin bootstrap.
- The default is unchanged: writes are available. The example configurations (`.mcp.json.example`, `.claude/settings.example.json`, the README) set `1`.
- The bank server gets annotations and descriptions only; it has no read-only switch because both its tools read.

**Alternatives considered.**
- Read-only by default. Rejected: it silently breaks every existing setup that writes through the server.
- A refusal as a JSON-RPC protocol error. Rejected: the tool result with `isError` is the MCP convention for a tool that cannot run, and the calling model sees its text.
- Splitting the writers into a second server. Rejected for now: more to register and keep in step, and the environment variable gives the same result.
- Accepting `true` or `yes`. Rejected: one exact value leaves no doubt what turns a safety switch on.

**Consequences.**
- Annotations are hints from the server, not enforcement; a client may ignore them. Read-only mode is the enforcement, and only for the YNAB server's writers.
- Every new tool needs annotations; `tools.test.ts` in each server fails without them. The YNAB test pins the exact read-only set.
- Nothing about the app's money path changed.
