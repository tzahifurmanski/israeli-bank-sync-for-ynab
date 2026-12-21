# 156. Agents use YNAB's own MCP server for the budget

- **Status:** Active
- **Date:** 2026-12-19
- **Area:** Credentials and security
- **Supersedes:** [#148](0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md)
- **Amends:** [#123](0123-annotate-every-mcp-tool-and-let-the-ynab-server-run-read-only.md)

**Context.** YNAB now runs an official MCP server at `https://api.ynab.com/mcp`. Its API page
names Claude (Claude Code included), ChatGPT (Codex included) and Gemini as supported clients.
The user signs in to YNAB in the browser, picks a default plan and chooses read-only or read and
write access. A read-only connection gets only the read tools. This repository had its own YNAB
MCP server (`mcp-servers/ynab`, reported as `israeli-bank-sync-ynab`): six readers and two
writers, with writes off unless `YNAB_MCP_ALLOW_WRITES=1` ([#148](0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md)).

Two facts pushed for a decision:
- **Its only real caller was one script outside the app.** The app, the worker, the demo and the
  scripts never used the server. They imported its API client (`ynab-client.ts`) directly.
- **YNAB's API page now addresses such servers.** It says that, because its API terms do not
  allow applications that "copy or duplicate YNAB products or services", MCP servers and other
  integrations that connect AI assistants to YNAB user data will not be approved as OAuth
  applications. This server used the owner's personal access token, not OAuth, so the sentence
  does not name it. But it shows that YNAB treats such a server as a duplicate of its own.

**The comparison, made before deciding.** It ran on the maintainer's own budget, read-only on
both sides; no row, payee or amount from it is recorded here.
- **Accounts and balances matched**, and so did one card's month of transactions, field by
  field. The ids YNAB appends to a split or a scheduled row matched on both sides too.
- **YNAB's per-payee totals matched** a recomputation from this server's rows.
- **The categories matched** where both listed them. YNAB's list leaves out its internal and
  "Ready to Assign" categories.
- **YNAB's replies are about a fifth the size**, with formatted amounts in place of the raw API
  JSON.
- **What YNAB's server does not give:**
  - rows carry no `import_id`, no `payee_id`, `category_id` or `account_id`, no flag and no
    `deleted` field;
  - a split shows as category "Split", and its lines appear only when the rows are filtered by
    category;
  - only clients YNAB allows can connect: a script that registered itself over OAuth was refused
    ("Redirect URI is not an allowed MCP client").

None of those gaps touches the app, which never used the server. They matter only to a tool
that would reproduce a sync, and the app is that tool.

**Decision.**
- **The YNAB MCP server is removed.** That covers `mcp-servers/ynab`, its workspace, its tests
  (including `src/ci/ynab-mcp-write-mode.test.ts`), its coverage suite and its CI start-up
  check. The switches it read (`YNAB_MCP_ALLOW_WRITES`, `YNAB_MCP_READ_ONLY`) go with it, and so
  does its `YNAB_TOKEN_REF` setting; `scripts/migrate-credentials-to-note.ts` still reads that
  variable for its own purpose.
- **The YNAB API client moves to `src/ynab/`**, unchanged: `ynab-client.ts`, `types.ts`, their
  tests and their test support. The web app still imports it as `@ynab-client`. The worker,
  the demo, the scenario harness and the scripts import it by its new path. Its tests run in
  the sync suite. It keeps its own bounded `op read` of the token for callers that pass none,
  so it stays on the `child_process` allow-list under its new path.
- **The agent documents point at YNAB's server** and register no local YNAB server. These are
  the README's "For AI agents" section, `docs/agents.md`, `llms.txt`, `.mcp.json.example` and
  SECURITY.md. They link YNAB's setup guide instead of giving per-client snippets, because
  YNAB's guide is what a client's sign-in follows. They tell the reader to connect it
  **read-only** for any agent that also has the review server, because its writers skip the
  review screen and that agent reads bank text other people wrote.
- **`src/ci/agent-docs.test.ts` holds the documents to this.** No snippet registers a server
  under a key that names YNAB. No agent document or `llms.txt` names `YNAB_MCP_*`,
  `YNAB_TOKEN_REF` or `mcp-servers/ynab`, and each names `https://api.ynab.com/mcp`. No
  backticked `ynab_*` tool name is left. `docs-defaults.test.ts` checks that
  `.mcp.json.example` registers exactly the bank and review servers.

**Alternatives considered.**
- **Keep only the six readers.** That keeps a read-only server that YNAB's own server now
  matches for what an agent asks. It costs about 700 lines, their tests, guards and docs, for a
  duplicate of a product YNAB runs. Rejected.
- **Keep the server as it was and add a pointer to YNAB's.** Rejected for the same reason, and
  because two documented YNAB servers make the reader choose without a reason to.
- **Move the client in a pull request of its own first.** The server's build has `rootDir:
  ./src` and cannot import a file outside it, so the server would have broken between the two
  pull requests. The move and the removal are separate commits of one pull request instead.

**Consequences.**
- **Removing the server drops no dependency.** `@modelcontextprotocol/sdk` stays for the bank
  and review servers. The four test suites are the sync core, the two MCP servers and the web
  app.
- **The write path to YNAB is the app's import alone**, after a person approves each row. YNAB's
  own server writes only when the user connects it with write access. That access is chosen in
  YNAB's sign-in, which this project cannot check or lock, so SECURITY.md names it as a known
  limit.
- **Callers outside this repository that imported the client by its old path must move to
  `src/ynab/ynab-client.ts`.** The maintainer's own scripts were changed beforehand to try the
  new path first and fall back to the old one.
- **The other decisions that named the server.** [#148](0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md)'s
  YNAB rules no longer apply. Its rule that the bank fetch is annotated not read-only still
  holds, and is pinned by the bank server's tests. [#123](0123-annotate-every-mcp-tool-and-let-the-ynab-server-run-read-only.md)'s
  annotations still hold for the servers that remain.
- **If YNAB's server ever stops serving agents**, a reader-only server is cheap to bring back on
  the same client. Its loss would be the reason to revisit this.
