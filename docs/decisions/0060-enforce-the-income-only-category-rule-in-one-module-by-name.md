# 60. Enforce the income-only category rule in one module, by name

- **Status:** Active
- **Date:** 2026-07-25
- **Area:** Import and YNAB
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 39 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** The owner reported expenses being suggested "Inflow: Ready to Assign", and one was imported into it. The root cause was a payee history that ignored direction: a payee whose income had gone to that category was offered it for an expense as well.

**Decision.**
- One pure module, `src/sync/category-policy.ts`, holds the rule: an income-only category is never allowed on a negative amount.
- A category is identified by name, because its id differs in every budget. The bare name and the "Group / Name" form are both accepted, and the group must be YNAB's internal one.
- The rule is enforced at every point a category is assigned.
- The payee history became aware of direction: `findPayeeCategory(payee, map, amount)`.

**Alternatives considered.** No comparison with an id-based or configured list is recorded, beyond the id differing per budget. These choices are recorded:
- The category picker shows a disallowed category disabled, not hidden, "so the reason is visible rather than the option mysteriously vanishing".
- The import route rejects such a row. It does not write it.
- Ordinary categories are deliberately not restricted by direction: "a refund belongs on the expense category it reverses".
- The check uses the category id, resolved against the session's own category list, not the display label.

**Consequences.**
- Any new place that assigns a category must go through this module. A later incident turned that into a written lesson: "An optional policy parameter on a pure function enforces nothing until every call site passes it".
- A session read from disk is healed: a disallowed category is cleared, and an approved row goes back to pending.
- The payee history refuses to count a forbidden pairing.
- YNAB's internal placeholder categories are left out of the category list.
- [#32](0032-hold-the-session-lock-across-the-whole-import-capture.md) later extended enforcement to the moment a row is edited.

**Sources.** `docs/STATUS.md`, entry "'Inflow: Ready to Assign' suggested on expenses" (2026-07-25); `docs/reference/sync-logic.md`; `src/sync/category-policy.ts`; `docs/LESSONS.md`; commit `efcfbca`.
