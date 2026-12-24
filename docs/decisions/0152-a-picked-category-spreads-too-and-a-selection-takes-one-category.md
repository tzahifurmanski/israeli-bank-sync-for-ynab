# 152. A picked category spreads too, and a selection takes one category

- **Status:** Amended by [#1077](1077-bulk-actions-touch-only-the-rows-the-review-shows.md)
- **Date:** 2026-12-15
- **Area:** Web app and review
- **Amends:** [#59](0059-propagate-a-category-within-the-review-only-with-no-persisted-store.md)
- **Since then:** A pick and an Approve on one row spread one after the other, never at once (`propagateCategoryToSiblings` waits for the earlier run from the same row), so the Approve's run finds nothing left to fill and one toast covers every fill, as this decision says. A bulk set takes only the selected rows the screen shows, not those a filter or a collapsed group hides ([#1077](1077-bulk-actions-touch-only-the-rows-the-review-shows.md)).

**Context.** [#59](0059-propagate-a-category-within-the-review-only-with-no-persisted-store.md)
spreads a category to the other rows of the same expense only when a row is approved. The owner
reviews by picking categories first and approving later, so after picking a category on one row
of a merchant that appeared three times, the other two still read "Needs category" until the
first was approved. And there was no way to give several selected rows one category: the
selection bar offered only Approve Selected and Ignore Selected.

**Decision.**
- **Spread on pick.** Picking a category in a row's picker spreads it exactly as approving does
  (`propagateCategoryToSiblings`, once the pick is saved): same matching, `session_learned` at
  `medium`, the filled rows stay pending, a toast offers Undo. Approving afterwards spreads nothing
  more.
- **Re-spread.** A row still holding an untouched fill (`holdsPropagatedFill`: its category equals
  its `session_learned` suggestion) is eligible too, so a corrected pick moves the earlier fills
  with it. A row whose category the person picked is never touched: picking changes the category
  but not the suggestion, so the two disagree. A fill that already holds the source's category is
  not written again.
- **Bulk "Set category".** The selection bar opens the row category picker and sets the pick on
  every selected row that can take it (`bulkCategoryFor`: pending, not a transfer, a split or a
  `categoryLocked` update, not `createOutcomeUnknown`, the category allowed for the row's amount and
  known to its session). Rows stay pending and the selection is kept, so Approve Selected is the
  next click. Each row is written through its own row PATCH, so every row rule still applies on the
  server; no route or API changed. The toast counts what was set and skipped, with Undo. A bulk set
  does not propagate: the person chose the rows.

**Alternatives considered.**
- Only suggesting the category on the other rows (a one-click item in their picker) instead of
  filling it: rejected by the owner; filling at `medium` already keeps the rows in triage.
- Filling only uncategorised rows, so a corrected pick leaves the earlier fills behind: rejected by
  the owner; the person would have to find and fix each one.
- Set and approve in one click: rejected by the owner; setting and approving stay two decisions.
- A new bulk route action that sets the category in one write: not chosen. The row PATCH already
  enforces every category rule; a second path would have to repeat them, and the number of rows a
  person selects is small.

**Consequences.**
- A row whose category the person picked to be exactly its `session_learned` suggestion is
  indistinguishable from an untouched fill, so a later spread of another category can replace it;
  the toast's Undo restores it.
- A bulk set writes the session file once per row, like propagation.
