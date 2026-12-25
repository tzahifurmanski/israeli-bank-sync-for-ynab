# 1086. Write exact-payee category rules from review under a store lock

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Hand-edited `config/category-rules.json` only supported regex `pattern` rules, so
users had to re-pick categories on repeat merchants until YNAB history accumulated enough
rows. Issue #86 asked for an in-review "Always categorise \<payee\> as \<category\>" offer
that writes a rule on click without changing the app's suggestion priority order.

**Decision.**

- Extend `config/category-rules.schema.json` and `src/sync/category-rules.ts` with exact-payee
  rules (`payee` + `sign: 'outflow' | 'inflow'` + `source: 'review'`), mutually exclusive with
  `pattern` (`oneOf`). Matching normalizes the payee name (`normalizePayeeName`) and checks
  the transaction sign.
- Write `config/category-rules.json` only through `updateCategoryRulesStore`
  (`src/sync/category-rules-io.ts`), serialized by `sharedWriteLock('category-rules')` in
  `web/src/lib/category-rules-store.ts`, validated against `config/category-rules.schema.json`,
  and backed up with `updateStoreFile`'s daily snapshots (`src/sync/store-file.ts`). A broken
  rules file is never overwritten (`ConfigFileError`, HTTP 409 naming `config/category-rules.json`).
- Prepend new `source: 'review'` rules before hand-written rules (or update an existing
  `source: 'review'` rule for the same normalized payee and sign in place) while preserving
  all other rules, their order, and top-level keys.
- Suppress the offer when a saved rule could not apply on the next sync: when the previous
  suggestion came from `payee_history` (or a history split suggestion), or when the payee was
  hand-edited and is not yet learned as an alias.

**Alternatives considered.** Reordering `resolvePayeeAndCategory` so rules override YNAB history
was rejected to keep the suggestion priority order unchanged. Writing rules without `source`
or without `sharedWriteLock` was rejected because a future rules screen needs to distinguish
app-written rules from hand-edited ones and concurrent edits must not race (DECISIONS #69).

**Consequences.** `src/ci/store-writers.test.ts` pins `updateCategoryRulesStore` to its single
web store caller. Income-only categories remain blocked on outflow rules via
`src/sync/category-policy.ts`.
