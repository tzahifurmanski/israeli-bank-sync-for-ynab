- The optional YNAB MCP server (`mcp-servers/ynab`, `israeli-bank-sync-ynab`) and its
  `YNAB_MCP_ALLOW_WRITES` and `YNAB_MCP_READ_ONLY` switches. For the budget, connect an agent
  to YNAB's own MCP server, `https://api.ynab.com/mcp`, read-only if the same agent has the
  review server. Remove a `ynab` entry from your MCP client's configuration. The app is
  unchanged; its YNAB client moved to `src/ynab/`, so a script of your own that imported
  `mcp-servers/ynab/src/ynab-client.ts` imports `src/ynab/ynab-client.ts` instead.
