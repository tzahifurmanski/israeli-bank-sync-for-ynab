# 143. Agents get an llms.txt, per-client MCP snippets and a demo walkthrough

- **Status:** Amended by [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md)
- **Date:** 2026-11-29
- **Area:** Documentation
- **Amends:** [#114](0114-docs-state-the-code-defaults-and-label-deployment-names-as-examples.md), [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
- **Since then:** Client snippets now run the installed review command. The bank server still runs from a clone. See [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md).

**Context.** The repository is about to be public, and one of the ways people will find and try
it is through an AI agent: an agent asked to look at the project, or a person who wants to give
their agent the MCP servers. The pieces existed (`AGENTS.md`, `docs/openapi.yaml`, the demo, the
review server, [#123](0123-annotate-every-mcp-tool-and-let-the-ynab-server-run-read-only.md)'s
read-only switch, [#131](0131-an-mcp-server-lets-an-agent-propose-on-pending-review-rows.md)'s
review server), but nothing tied them together for an agent arriving cold, the only MCP setup
shown was Claude Code's project file, and nobody had run the review server against the demo
end to end and written down what came back. Checking the existing text against Claude Code
also found it wrong in one place: the MCP READMEs and the setup reference said to register the
servers in `~/.claude/settings.local.json`, and Claude Code (2.1.332) does not read
`mcpServers` from a `settings.json` or `settings.local.json`, at user or project level.

**Decision.**

- **`llms.txt` at the repository root**, in the llmstxt.org shape: an H1 with the product name,
  a blockquote summary, two short paragraphs (what it is and is not, how to try it offline),
  and `##` sections of links with one line each: the README, `docs/agents.md`, `AGENTS.md`, the
  three MCP servers under the names they report, `docs/openapi.yaml`, `SECURITY.md`, the
  architecture, the decision index and `docs/process.md`. At most 60 lines.
- **Its links are relative, all of them.** A relative link resolves in a clone (where a coding
  agent reads files), on GitHub's file view and on its raw-file host (each relative to where
  `llms.txt` is served), in a fork, and before the repository is published; and a test can check
  every one offline. Absolute links to the public repository would send a fork's reader to
  upstream and could only be checked over the network. The cost: a reader handed the bare text,
  with no address, must know it sits at the repository root, so the file says so in one line.
- **The README's "For AI agents" section** is a table (server, what it does, what it needs) and
  one collapsible snippet per client: Claude Code (`.mcp.json`, which stays equal to
  `.mcp.json.example`, and `claude mcp add`), Cursor (`.cursor/mcp.json`), Codex CLI
  (`[mcp_servers.<name>]` in `~/.codex/config.toml`) and VS Code (`.vscode/mcp.json`, top-level
  `servers`). Every snippet runs `node` on `mcp-servers/<server>/dist/index.js` and sets
  `YNAB_MCP_READ_ONLY=1`, the suggested first try. Each format was checked against the client,
  not written from memory, on 2026-11-29:
  - Claude Code 2.1.332, the installed CLI, in a throwaway project with `CLAUDE_CONFIG_DIR` set
    to a throwaway directory, so no real configuration was touched: `claude mcp add --scope
    project` writes `.mcp.json` with `"type": "stdio"`; `claude mcp list` shows the review
    server "Connected" on a relative path from the repository root, and a project's servers as
    "Pending approval" until approved; servers put in a `settings.json` or `settings.local.json`
    are not listed.
  - Cursor, from its MCP documentation: `mcpServers`, `type: "stdio"`, `command`, `args`, `env`,
    and `${workspaceFolder}` as the folder holding `.cursor/mcp.json`.
  - Codex CLI, from its configuration reference and MCP page: `[mcp_servers.<id>]` with
    `command`, `args` and an `[mcp_servers.<id>.env]` table, `codex mcp add <name> --env K=V --
    <command>`, and a project's `.codex/config.toml` read only once the project is trusted. The
    Codex CLI on the machine that wrote this does not start (its platform binary is missing), so
    the TOML was checked with a TOML parser and the documentation, not with the CLI.
  - VS Code, from its MCP configuration reference: top-level `servers`, `type` required, `cwd`
    defaulting to the workspace folder, `${workspaceFolder}` as a predefined variable.
- **`docs/agents.md`** holds what does not fit the README: the three servers with their tools
  and credentials, notes per client, the safety rules and one walkthrough. The walkthrough was
  run for real against `npm run demo -- --no-open`: a one-account sync through `POST /api/sync`,
  the built review server started over stdio and driven with `initialize`, `tools/list`,
  `review_list_sessions`, `review_get_rows` and one `review_propose`, the proposal read back
  from `GET /api/sessions/<id>` (`categorySuggestion.source: "agent"`, `agentMemo`,
  `agentRevision: 1`, the row still pending), a proposal carrying `reviewStatus` refused by
  name, then `SIGTERM` to the launcher, which removed its temporary root. Its example values are
  that run's, on invented data.
- **The wrong instruction is corrected, and its file goes.** The three MCP READMEs and
  `docs/reference/setup-and-integrations.md` no longer say to register the servers in a
  settings file. `.claude/settings.example.json` is deleted: it was `.mcp.json.example` with
  absolute paths, under the name of a file Claude Code reads settings from and never servers,
  so its name told readers the wrong thing ([#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
  had kept it for its servers). An absolute-path setup is `claude mcp add --scope user`, or the
  README's Codex snippet. `src/ci/docs-defaults.test.ts` keeps every check it made on the file,
  now on `.mcp.json.example`: the token reference, the read-only value, the app URL, the bank
  vault set to the web app's vault, and the README block carrying the same values
  ([#114](0114-docs-state-the-code-defaults-and-label-deployment-names-as-examples.md) had
  pinned both files). The scanner tests in `loopback-bind.test.ts` and
  `webpack-bundler.test.ts` that named it as a sibling of the skipped local settings name
  another file there instead, so they still prove the skip list is exact.
- **A guard holds the documents to the code**, `src/ci/agent-docs.test.ts`. It reads the
  servers' reported names from their `index.ts`, the read-only switch from the YNAB server's
  `READ_ONLY_ENV` and `isReadOnlyMode`, the address rule from the review server's
  `resolveAppUrl`, the tools from each server's `TOOLS`, and the demo's flags and port from
  `parseDemoArgs` and `DEFAULT_DEMO_PORT`. It fails when `llms.txt` loses its shape, grows past
  60 lines, links an absolute or missing target or misnames a server; when a JSON or TOML
  snippet does not parse; when a server entry does not run `node` on an entry file its
  workspace builds (`package.json` `main` and `tsconfig.json` `outDir`/`rootDir`, no build
  needed) under its own key; when a YNAB entry or a stated `YNAB_MCP_READ_ONLY` value would not
  turn read-only on; when a review address would be refused; when a tool the documents name does
  not exist, or the walkthrough leaves a review tool out; and when the walkthrough's
  `review_propose` call carries a key the tool's input schema does not take. Each part was seen
  to go red: renaming the review server's reported name in its source, writing `"true"` for the
  Codex snippet's read-only value, pointing the Cursor `ynab` entry at the review server, and
  renaming a tool in the walkthrough.
- **Nothing is packaged.** The servers stay `private` workspaces run from a clone. `docs/STATUS.md`
  keeps "Packaging the MCP servers" (npm and the MCP registry) under Planned, and every new
  document says the servers are not published.

**Alternatives considered.**

- *Absolute links in `llms.txt`.* Rejected for the reasons above; the llmstxt.org examples use
  absolute URLs, but the format only asks for links, and a relative one is a URL reference.
- *An `llms-full.txt` with the documents inlined.* Not done: it would be a second copy of the
  README and the MCP READMEs to keep in step, and an agent that can fetch one file can fetch the
  ones it links.
- *All the snippets in `docs/agents.md`, none in the README.* Rejected: the README is what a
  person reads first, and the snippets are short when collapsed. The walkthrough's own entries,
  which point at the demo, live in `docs/agents.md`.
- *A TOML library to parse the Codex snippet in the test.* Rejected: a dependency for one
  snippet. The test's parser takes only tables, strings and string arrays and fails on any other
  line, so a snippet that grows past it fails rather than passing unread.
- *Checking the client formats in CI.* Not possible without the clients and the network. The
  formats were checked by hand, as recorded above; the test holds everything the repository
  itself decides.
- *Keeping `.claude/settings.example.json` and describing it as a template to copy from.*
  Rejected: a second copy of `.mcp.json.example` to keep in step, whose name would go on
  suggesting a settings file Claude Code reads servers from. Renaming it was rejected for the
  same duplication.

**Consequences.**

- A change to a server's reported name, its tools, the read-only switch, the review address
  rule, the demo's flags or port, or a workspace's build output fails the guard until the agent
  documents follow.
- The clients' formats are outside the test. When a client changes its format, or a new client
  is added, check it against that client as above and update this record's list.
- A new MCP server needs an entry in `llms.txt` and in each client's snippet, or the guard
  fails (it expects three servers and every server in every form).
- An agent arriving at the repository has one short file to read first, and a person has one
  walkthrough that shows the whole loop on invented data: the agent proposes, the person
  approves, and nothing reaches a real bank or budget.
