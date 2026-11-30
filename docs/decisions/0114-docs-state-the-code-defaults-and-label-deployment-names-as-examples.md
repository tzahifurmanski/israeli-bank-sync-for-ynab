# 114. Docs state the code defaults and label deployment names as examples

- **Status:** Amended by [#143](0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md)
- **Date:** 2026-11-27
- **Area:** Documentation
- **Since then:** `.claude/settings.example.json` was deleted, and the checks `src/ci/docs-defaults.test.ts` made on it now hold `.mcp.json.example` to the same defaults and to the README's block ([#143](0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md)).

**Context.** The repository is being prepared for publication (YNA-186). A stranger who
followed the docs met several different "defaults" for the same thing. The MCP vault was
`Finance` in the code and `YNAB-Automation` in the README's example block, while
`.claude/settings.example.json` showed `Finance` and a YNAB token reference
(`op://Finance/YNAB/api_token`) that matched no code path. The README's item table used the
names of one deployment (`BankHapoalim`, `VisaCal`) as if they were defaults, and the code
defaults are `Hapoalim` and `CAL`. Three more statements were also loose: the Node version
(`engines` says 22, `.nvmrc` pins 26, CI tests only 26), a claim of "no AI anywhere" next to
MCP servers that let an AI agent read bank data and write to YNAB, and the status of our
scraper patch against upstream.

**Decision.**
- The docs state the code defaults, and each default is cited to its source. The web app: vault
  `YNAB-Automation`, item `YNAB-Sync-Credentials`, overridden by `YNAB_SYNC_OP_VAULT` and
  `YNAB_SYNC_OP_ITEM`. The israeli-banks MCP server: vault `Finance`, overridden by
  `ISRAELI_BANKS_VAULT`, with per-provider item names `Hapoalim`, `CAL`, `Max`, `Isracard`,
  `OneZero`. The fallback scripts: vault `YNAB-Automation`. The ynab MCP server: token
  reference `op://YNAB-Automation/ynab_api_token/password`, overridden by `YNAB_TOKEN_REF`.
- Any other name in the docs is one deployment's naming and is labelled as an example the
  reader replaces. `.claude/settings.example.json` uses the same example values as the
  README, and `src/ci/docs-defaults.test.ts` pins both the defaults and the example.
- The code defaults are deliberately unchanged. The `Finance` default of the MCP server is a
  standing "do not fix" rule, and changing a default silently moves where a live setup
  looks for its credentials.
- Prose uses the provider key from `config/accounts.schema.json` for a provider key, the
  bank's name for a bank, and an item name only in the item table.
- Node: 22 is the declared minimum, and 26 is the version CI tests. `engines` is not changed
  without compatibility evidence.
- "No AI" means no AI in the money path. Categorisation and matching are deterministic and a
  person approves every row. The optional MCP servers let an AI agent read bank data and
  write to YNAB only when the user runs them. See [#24](0024-remove-ai-entirely-and-retire-the-legacy-per-account.md).
- [docs/patches/UPSTREAM.md](../patches/UPSTREAM.md) lists each patch hunk with its upstream
  status and the condition for dropping it. It is rechecked whenever Dependabot proposes a
  scraper bump, and a hunk is dropped only after the canary sync that bump needs anyway.

**Alternatives considered.** Change the MCP default to `YNAB-Automation` so all defaults
agree: rejected, because it breaks the "do not fix" rule and could point a live MCP setup at
the wrong vault. Raise `engines` to 26: rejected, because it is a compatibility claim that
needs evidence, not a docs change. Keep "no AI anywhere": rejected, because it is untrue of
the MCP servers' purpose.

**Consequences.** A code default that changes must change the docs in the same pull request,
or `docs-defaults.test.ts` fails. The test reads the defaults from the source text, so a
rewrite of those lines also needs the test's patterns updated.
