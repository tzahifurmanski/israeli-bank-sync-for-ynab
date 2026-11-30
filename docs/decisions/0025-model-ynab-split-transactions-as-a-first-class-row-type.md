# 25. Model YNAB split transactions as a first-class row type

- **Status:** Active
- **Date:** 2026-07-25
- **Area:** Import and YNAB
- **Original title:** YNAB split transactions modelled end to end (YNA-46, 2026-07-25)
- **Amends:** [#8](0008-require-a-category-on-every-transaction-before-import.md)

**Decision:** a review row is now exactly one of three modes — single category, inter-account transfer, or **split** — and a split is a first-class row shape (`splitLines: SplitLine[] | null`) that imports as a real YNAB split (`category_id: null` + `subtransactions[]`). The unassignable "Split" pseudo-category can no longer reach YNAB from any path.

**Key sub-decisions:**

- **Two fields, not one.** `splitLines` is the user's *decision* (drives `rowIsApprovable` and the import payload); `splitSuggestion` is a *learned template* that is never importable. Collapsing them would let a machine-generated split be bulk-approved without anyone looking at it — which is exactly how 8 rows were imported with an unusable category on 2026-07-24, in a new costume. Mirrors the existing `categoryId` vs `categorySuggestion` idiom.
- **Milliunits everywhere below the UI.** `-33.33 + -33.33 + -33.34 === -100.00000000000001` in IEEE-754, and YNAB rejects a subtransaction sum that isn't exactly the parent amount. `src/sync/splits.ts` is integer-only with no epsilon anywhere; conversion happens at the input/display edges and in `expectedTotalMilliunits` only. The editor must use `toMilliunits`, never `Number(x) * 1000` (`parseFloat('20.09') * 1000 === 20089.999999999996`).
- **Fix at the source, not at the exit.** `resolvePayeeAndCategory` no longer pre-fills a category id that is absent from the session's assignable snapshot; it clears it and offers a split suggestion instead. The trigger is *"the resolved category is unassignable"*, **not** *"this payee has split history"* — a payee that split once and was categorized 17 times keeps its real category. `stripUnassignableCategories` stays, but only for legacy sessions already on disk.
- **No hardcoded Split UUID.** That id is budget-specific. Detection is structural (`subtransactions` present) or set-based (absent from the assignable snapshot). Both helpers deliberately **no-op on an empty snapshot** — an empty snapshot means we don't *know* what is assignable, and treating everything as unassignable would blank out every category.
- **`categoryLocked` is load-bearing.** An already-split YNAB transaction is read-only in review (the API forbids changing a split's `category_id`), but its payee/memo/approved update is still worth importing — so it is approvable *without* a category. Without this flag, removing the bogus pre-fill would have made every real split permanently un-approvable, re-creating the "review that can't be finished" bug fixed one PR earlier.
- **`expectedTotalMilliunits` is one shared function.** A pending row's split must sum to the **existing YNAB amount**, not the bank amount — a split-conversion update carries no `amount` (every other pending update does since #44) and YNAB ignores amount changes on splits. Real data: bank −187.36 vs YNAB −191.33. Using the bank amount would build a request YNAB refuses.
- **Suggestions are never rescaled.** A learned shape is pre-filled at its template amounts and the leftover shown as a remainder the user clears in one click. Proportional scaling would invent wrong numbers for the *fixed* components of a bill whose total moved because one component changed — and an auto-balanced pre-fill would be approvable without being looked at.
- **A conversion is proven, not assumed.** See §Measured API behaviour below: converting a pending row emits a read-back that confirms the split actually landed, and reports an actionable per-row error if YNAB accepted the call but ignored it.

**Measured API behaviour** (probe `scripts/probe-ynab-splits.ts`, run against the real budget, 2026-07-25 — these are measurements, not documentation; do not "correct" them from memory):
- Converting a **non-split** transaction into a split via `PUT` + `category_id: null` + `subtransactions[]` **is supported** — this contradicts the widely repeated claim that it is not. Verified by read-back, not by trusting the 200.
- An existing split's `category_id` **cannot** be changed (the call succeeds and is ignored), and its sub-categories **survive** a payee/memo/approved update untouched — the assumption the whole `categoryLocked` path rests on.
- Creating a transaction with the unassignable Split id is **accepted and silently uncategorized** — which is what happened to the 8 rows on 2026-07-24.
- `DELETE` works, but the **single-transaction `GET` returns 404 for a deleted row** — it does *not* return it with `deleted: true` (that tombstone appears only in the list/delta endpoint). Anything verifying a delete must treat 404 as confirmation; assuming otherwise made the first probe run report a false cleanup failure.
- **Not proven:** conversion on a *scheduled-occurrence* id (`{uuid}_{date}`), the shape every real pending row in this app carries. It was deliberately not attempted, because that would have converted one of the owner's real transactions. This is why the import path verifies by read-back rather than trusting the response.
