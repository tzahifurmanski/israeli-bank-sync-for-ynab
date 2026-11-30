# 63. Run `op` with an argument list only, and never print a secret

- **Status:** Amended by [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)
- **Date:** 2026-09-02
- **Area:** Credentials and security
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 71 and not written down at the time. This record is assembled from the sources listed at the end.
- **Since then:** Every `op` call is also bounded at 120 s and killed with SIGKILL at the bound, in the app runner and in both MCP servers ([#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)).

**Context.** The September 2026 audit found the last three places that built an `op` command as a shell string from a value a caller supplies, such as an item name or a reference taken from the environment. It also found the OneZero bootstrap script printing the long-lived token and accepting it as an argument.

**Decision.**
- Every `op` call is `execFileSync` with an argument list. There is no shell string anywhere.
- Vault and item names are validated against one pattern, `OP_NAME_PATTERN`, at the MCP tool boundary, in the clients, and in the field reader.
- A secret being written goes to `op` on standard input (`op item edit --template /dev/stdin`). It is never an argument and never printed.
- One runner, `src/credentials/op-exec.ts`, is shared by the modules under `src/credentials/`.

**Alternatives considered.** None recorded. These were fixes for audit findings, each reproduced by a failing test first.

**Consequences.**
- The name pattern is duplicated in the YNAB server and pinned equal by a test, because the two servers are separate packages.
- The owner checked on a throwaway item that `op item edit --template /dev/stdin` reads its template when run this way.
- Three `op` calls still bypass the shared runner: the two MCP clients, which are documented exceptions, and one `op whoami` in the migration script (YNA-128). All three use an argument list.
- The same pull request hardened the YNAB client: a 30 second timeout, one retry on a 429, encoded path segments, and an allow-list of fields an update may set.

**Sources.** `docs/STATUS.md`, entry "Hardening sweep PR-A" (2026-09-02); `docs/superpowers/specs/2026-09-01-hardening-sweep-design.md`; `src/credentials/op-exec.ts`; `mcp-servers/israeli-banks/src/op-name.ts`; commit `b877779`.
