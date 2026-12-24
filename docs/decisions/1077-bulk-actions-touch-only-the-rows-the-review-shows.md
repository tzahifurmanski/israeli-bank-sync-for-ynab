# 1077. Bulk actions touch only the rows the review shows

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review
- **Amends:** [#152](0152-a-picked-category-spreads-too-and-a-selection-takes-one-category.md)

**Context.** The review can be narrowed by search, date range, category, tab, row type and, on
the multi-account screen, account, and its groups can be collapsed. A row checked before any of
these keeps its check while it is out of sight. A bulk action that read the raw selection, or the
whole session, would approve, ignore or recategorise rows the person was not looking at.

**Decision.**
- **Only visible rows.** A bulk action acts only on rows the screen shows at the click. A row
  left out by a filter, the search or the account chip is hidden, and so is a row in a collapsed
  group. Approve Selected, Ignore Selected and "Set category" take the rows that are both checked
  and visible.
- **Approve All and Approve high-confidence** take the visible selection, or the visible rows when
  nothing visible is checked. The selection is judged over the whole table: when it lies in one
  account only, the other accounts approve nothing.
- **The server keeps its checks.** A narrowed approval sends `rowIds`, so the bulk route applies
  its own approval rules within that scope. A visible selection is always sent as `rowIds`.
- **What a tab remembers.** Search, filters, sort and the account chip are kept in the tab's
  `sessionStorage`, per review: the session on `/session/[id]`, the set of requested accounts on
  `/review`, so finishing or re-syncing one account loses nothing. The selection and the
  collapsed groups are not kept.

**Alternatives considered.**
- Act on every checked row, hidden ones included. Rejected: a person would approve or ignore rows
  they cannot see.
- Do nothing when every checked row is hidden. Rejected: Approve All then does nothing and says
  nothing.
- Key the remembered view by the loaded sessions. Rejected: the key changes when an account's
  review is finished, imported or synced again, and the same address loses its filters.

**Consequences.**
- Spreading a category from one row (a pick or an approval,
  [#152](0152-a-picked-category-spreads-too-and-a-selection-takes-one-category.md)) is unchanged
  and is not a bulk action in this sense: it can still fill rows of the same expense that a
  filter, the account chip or a collapsed group hides. The filled rows stay pending, and the
  toast counts them and offers Undo.
- Import and Finish review are not narrowed: they act on the whole review, so a row approved
  earlier and hidden now is still imported.
