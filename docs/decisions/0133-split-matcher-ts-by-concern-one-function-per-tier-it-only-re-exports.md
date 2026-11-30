# 133. Split matcher.ts by concern, one function per tier; it only re-exports

- **Status:** Active
- **Date:** 2026-11-28
- **Area:** Sync and matching

**Context.** YNA-138, first half. `src/sync/matcher.ts` had grown to 1,925 lines holding nine unrelated jobs: milliunit conversion, import ids, the match tiers, payee names, the payee history maps, the YNAB request bodies, the review approval rules, the transfer label and the scraper-row normaliser. `matchTransactions` alone was 445 lines: two loops whose tiers were `continue` branches with closures over shared mutable state, so the order of the tiers ([#70](0070-reserve-every-exact-import-id-match-before-any-weaker.md) is about exactly that order) could only be read by scrolling the whole function. Thirty-two files import from `matcher.ts`, the web app's client bundle among them. The import route's own split is a later step and another branch is changing that file, so this one had to leave every importer as it is.

**Decision.**
- **Nine modules, one concern each**, under `src/sync/`, each pure and each with its `.js→.ts` alias in `web/next.config.ts` (all of them reach client bundles through `matcher.ts`):
  - `milliunits.ts`: `toMilliunits`, `fromMilliunits`.
  - `match-criteria.ts`: the day windows (`MATCH_LOOKBACK_DAYS` and the reaches built on it), `isPendingTransaction`, the ledger key `providerKey`, and the pairwise date+amount tests (`transactionsMatch` is also the update builders' cleared check).
  - `match-transactions.ts`: `MatchOptions`, `matchTransactions`, the indexes it builds and the reservation of exact import ids.
  - `match-tiers.ts`: one function per tier.
  - `import-id.ts`: building, reading and bridging import ids (`generateImportId`, `buildImportId`, `importIdAmount`, `importIdCandidates`, `LEGACY_IMPORT_ID_CODES`).
  - `payee-names.ts`: `normalizePayeeName`, `payeeNamesMatch`, `findMatchingPayee` and their shared `MIN_PAYEE_MATCH_LENGTH`, and the transfer label's parser beside its one producer (`isTransferPayeeName`, `transferPayeeLabel`).
  - `payee-history.ts`: the payee → category and payee → split-shape maps and their lookups.
  - `ynab-payloads.ts`: the create and update bodies, `writesBankTruth`, `nonBlank`, and the strip of unassignable category ids.
  - `row-approval.ts`: `rowIsApprovable`, `isAutoApprovable`, `expectedTotalMilliunits` and the row-patch transforms in their one composition (`composeRowUpdate`).
  - `provider-transaction.ts`: `parseProviderDate`, `normalizeProviderTransaction`.
- **`matcher.ts` is a re-export and holds no code.** It exports exactly the names it exported before (39 values and their types), so no importer changed. New code imports the module that owns a name. A new export goes in its owning module, and into `matcher.ts` only if an existing importer needs it by that path.
- **One function per tier, the order in one screen.** `match-transactions.ts` lists the tiers in two arrays, pass 1 (import id 1, ledger 1.5, cleared date+amount 2, pending date+amount 3) and pass 2 (restatement repair 3.25, legacy id on date alone 3.3, transfer placeholder 3.5, pending payee 4, fuzzy payee 5, schedule-merged 5.5), and a row no tier claims is new (6). Each tier takes one bank row (`MatchRow`: the row, its position, its ledger key, its milliunits and its tie-break) and the run's state (`MatchState`, read-only to it; pass 2's adds the rows pass 1 left) and returns a `Claim` (the YNAB row, `matched` or `pending`) or nothing. No tier writes the claimed set: `matchTransactions` places each claim, so within one row every tier sees the same set.
- **The reservation of [#70](0070-reserve-every-exact-import-id-match-before-any-weaker.md) is a named step before either pass** (`reserveExactImportIds`), the one other writer of the claimed set. The import-id tier still takes its reserved match at its row's turn.
- A new tier is a function in `match-tiers.ts`, one line in its pass, and a permutation test ([#70](0070-reserve-every-exact-import-id-match-before-any-weaker.md)); `src/sync/match-transactions.test.ts` pins the order of every adjacent pair within a pass.

**Alternatives considered.**
- Migrate every importer to the new modules in the same change. Rejected for now: it touches 32 files, one of them the import route another branch is rewriting, and a pure move is easier to review on its own. Importers can move module by module later, and `matcher.ts` can go once none is left.
- Keep `matchTransactions` whole and only move it. Rejected: the order of the tiers is the rule most likely to be broken by an edit, and it was the hardest thing in the file to see.
- Let each tier push its own result and mark its own claim, as the closures did. Rejected: a tier that writes shared state can make the next tier's answer depend on it within one row. Returning a claim keeps the tiers pure and puts every write in two places.
- A `utils` module for the leftovers (`nonBlank`, `isTransferRow`). Rejected: each went to the module whose rule it is (the memo rule with the update bodies, the transfer-row test with approval).

**Consequences.**
- No behaviour changed. The existing tests pass with no assertion edited. A throwaway differential harness ran the original and the refactored `matchTransactions` over 20,000 random inputs built from `src/sync/test-support` (random order, duplicate rows and amounts, pending rows, legacy and restated ids, transfers, ledger entries, directives) and compared the results by value and by object identity, with no difference. Removing any one tier changed between 1 and 1,874 of 5,000 cases, so the inputs reach every tier.
- A tier swap used to pass the suite. Swapping cleared and pending date+amount, restatement and legacy, legacy and placeholder, placeholder and payee, payee and fuzzy payee, or fuzzy payee and schedule-merged left all 3,024 tests green. `src/sync/match-transactions.test.ts` now fails on each swap; dropping the reservation fails the permutation tests in `matcher.test.ts`, as before.
- Every module under `src/sync/` that the web bundle reaches still needs its alias in `web/next.config.ts`; only `npm run build --workspace=web` catches a missing one.
- Code comments elsewhere that say a name "lives in `matcher.ts`" still find it there by import, but its source is now the module that owns it.
