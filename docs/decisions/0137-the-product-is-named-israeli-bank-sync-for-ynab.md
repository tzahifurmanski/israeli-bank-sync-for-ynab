# 137. The product is named Israeli Bank Sync for YNAB

- **Status:** Amended by [#141](0141-packages-mcp-servers-and-schema-ids-carry-the-product-name.md)
- **Date:** 2026-11-28
- **Area:** Product and architecture
- **Since then:** The package names, the MCP servers' reported names and the config schemas' ids changed to the product name now, not at the cut-over ([#141](0141-packages-mcp-servers-and-schema-ids-carry-the-product-name.md)); the kept spellings are unchanged.

**Context.** The project was built under a working name that put "YNAB" first. YNAB's API terms say an application's name and its web address "must not include "YNAB" or "You Need A Budget" unless preceded by the word "for"", and give "Currency Tools for YNAB" as acceptable and "YNAB Transaction Syncer" as not. The working name was of the second kind. It was also generic: several projects carry a variant of it, and it said nothing about Israel.

**Decision.**
- The product's name is **Israeli Bank Sync for YNAB**. Its repository will be `israeli-bank-sync-for-ynab`.
- The name is descriptive on purpose. The owner chose it over a short brand word: it says what the project is to the people who search for it, and it needs no explaining.
- The tagline is "Bank and card transactions, reviewed by you before they reach your budget". It does not repeat "for YNAB", and it says the thing the word "sync" leaves out: a person approves every row.
- The README Disclaimer also carries the not-affiliated statement in the wording YNAB's API terms give.
- A test holds the rule: every "YNAB" in the name follows "for", and the name ends with "for YNAB" (`src/ci/product-name.test.ts`).

**What does not change.** The `YNAB_SYNC_` environment variables, the default 1Password note name, the log file name, the browser storage key and the temporary directory prefix keep their spellings. They are contracts with an installed copy, and none is an application name or a web address. Package names, the config schemas' ids and the clone address change with the repository, at publication (`docs/launch/rename-checklist.md`).

**Alternatives considered.**
- A short Hebrew word as the name with the description as its tagline: easier to cite and to brand, but it has to be explained every time.
- A longer descriptive name that lists cards too: a description, not a name; "bank" stands for both, and the tagline says "bank and card".
- Keeping the working name: against YNAB's rule for application names.

**Consequences.** Decision records, lessons and other dated documents keep the working name where they used it; they are history. A descriptive name sits close to the scraper library's and to older projects' names, so the README says early what this project does differently.
