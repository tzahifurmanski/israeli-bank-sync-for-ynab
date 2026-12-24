# 141. Packages, MCP servers and schema ids carry the product name

- **Status:** Amended by [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md)
- **Date:** 2026-11-29
- **Area:** Product and architecture
- **Amends:** [#137](0137-the-product-is-named-israeli-bank-sync-for-ynab.md)
- **Since then:** The review package and bin now use the name the MCP server reports. See [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md).

**Context.** Decision 137 named the product and left the identifiers for the cut-over. Those identifiers are what a stranger sees first: the package names in `npm ls`, the server names an MCP client lists, the `$id` of a config schema. Two of them broke YNAB's rule for names: the YNAB server reported `ynab-mcp-server`, and the review server `ynab-sync-review-mcp-server`. The repository's public address is fixed (`israeli-bank-sync-for-ynab`), so there was nothing left to wait for.

**Decision.**
- The root package is `israeli-bank-sync-for-ynab`. The workspaces are `@israeli-bank-sync-for-ynab/web`, `.../mcp-israeli-banks`, `.../mcp-ynab` and `.../mcp-review`. Directories do not move, so every `--workspace=` flag stays.
- Each MCP server reports `israeli-bank-sync-<role>`: `israeli-bank-sync-banks`, `israeli-bank-sync-ynab`, `israeli-bank-sync-review`. None starts with "YNAB", and the three sort together in a client's list. The tool names (`ynab_*`, `review_*`) are API surface and stay.
- The four config schemas' `$id` is a raw-file address under the new repository (`raw.githubusercontent.com/<owner>/israeli-bank-sync-for-ynab/main/config/<file>`), the form a schema store or an editor can fetch.
- Titles and prose that named the working name name the product instead, and `docs/ARCHITECTURE.md` loses its stale date.
- A test (`src/ci/product-name.test.ts`) fails when a tracked file outside an explicit allow-list spells `ynab-sync`, `ynab_sync` or the `@ynab-sync/` scope in any case. The allow-list has a reason for each entry: decision records, the lessons and performance logs, the rename checklist, the guard itself, and these spellings, which stay: the `YNAB_SYNC_` environment variables, the `YNAB-Sync-Credentials` note, the log file `ynab-sync.log`, the browser storage key, the worker browser directory prefix and the demo launcher's identifiers.

**Alternatives considered.**
- Renaming the kept spellings with a fallback that reads the old ones: it costs code and a test per name for a user who has nothing to gain, and the README says plainly why they differ.
- Keeping `israeli-banks-mcp-server` and renaming only the two servers that broke the rule: three names in two schemes.
- `israeli-bank-sync-for-ynab-review` for the servers: every name would carry "for YNAB" and be too long to read in a client's list.

**Consequences.** An installed copy's MCP client configuration is keyed by the name the user chose in `.mcp.json`, not by the reported name, so nothing breaks. A package-lock file regenerated under the new names is a names-only change. A new identifier that must keep the old spelling is a new allow-list entry with its reason; anything else is the product name.
