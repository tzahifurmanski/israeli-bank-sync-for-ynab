# 59. Propagate a category within the review only, with no persisted store

- **Status:** Amended by [#151](0151-a-picked-category-spreads-too-and-a-selection-takes-one-category.md)
- **Date:** 2026-07-25
- **Area:** Web app and review
- **Since then:** Picking a category spreads it too, not only approving; a row still holding an untouched fill follows a corrected pick; and the selection bar sets one category on many rows ([#151](0151-a-picked-category-spreads-too-and-a-selection-takes-one-category.md)).
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 37 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** A merchant with no history in YNAB can appear many times in one sync, and every occurrence arrives uncategorised. The owner was assigning the same category by hand, over and over.

**Decision.** Approving a row that has a category fills that category into other rows that are still pending, still uncategorised, and share its normalised payee or its normalised bank description. This reaches across every session loaded in the review. A filled row stays pending and is marked as learned in this session, with medium confidence. Each write checks the row's live state first, and nothing is overwritten.

**Alternatives considered.**
- A stored map of payee to category: rejected. "a `config/category-aliases.json` would duplicate that machinery and carry category ids that can go stale (a payee name can't)". The owner chose this over the stored option.
- High confidence for filled rows: rejected, because it would lift them out of the triage queue. The owner chose medium during the security review, overriding the approved plan.
- Matching on the payee alone, or on the description alone: rejected, because either one alone leaves rows stranded.

**Consequences.**
- The description match is skipped for a row whose payee was set by a rule.
- An income-only category never spreads to an expense. An ordinary category spreads in both directions.
- The review at the time left two items open: Undo replays a snapshot that can be stale, and one approval can rewrite the session file several times.

**Sources.** `docs/STATUS.md`, entry "Category propagation — categorize a repeated merchant once" (2026-07-25); `docs/reference/sync-logic.md`; `src/sync/category-propagation.ts`; commits `04cc5f5` and `bed2437`.
