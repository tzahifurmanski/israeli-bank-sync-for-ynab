# 1081. Only the review MCP server ships as an npm package

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** CI and process
- **Amends:** [#109](0109-license-the-project-agpl-3-0-only-the-scraper-patch-stays-mit.md), [#141](0141-packages-mcp-servers-and-schema-ids-carry-the-product-name.md), [#143](0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md)

**Context.** Both servers were private because the bank scraper depends on a patch applied
during installation at the repository root. The review server uses only the MCP SDK and the
running app's HTTP routes. Requiring each client to locate a built clone adds setup work.

**Decision.** Give the review package and its executable the server's reported name,
`israeli-bank-sync-review`. Build it when packing and include the licence and notices from the
same checkout. Client examples run the installed command. Keep the existing client formats
checked in decision 143.

**Alternatives considered.** Packaging both together would require choosing how to distribute
the patched scraper. The maintainer can make that choice independently.

**Consequences.** The bank workspace stays private. The review tarball can be installed before
publication. The app still runs locally and must be at least as new as the server.
