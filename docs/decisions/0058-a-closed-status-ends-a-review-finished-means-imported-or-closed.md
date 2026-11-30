# 58. A closed status ends a review; finished means imported or closed

- **Status:** Amended by [#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md)
- **Date:** 2026-07-25
- **Area:** Web app and review
- **Amends:** [#14](0014-derive-the-dashboard-in-a-pure-view-model-module.md), [#15](0015-model-the-sync-journey-as-routes-with-a-pluggable-sync.md), [#16](0016-add-multi-account-review-alongside-the-single-session.md)
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 36 and not written down at the time. This record is assembled from the sources listed at the end.
- **Since then:** Closing a review now also records the rows the owner ignored ([#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md)).

**Context.** Nothing could move a session off `pending_review` when every row was skipped. Only the import route wrote the status, and Import is disabled when no row is approved. The owner reported it on a card account: a review that could never be finished.

**Decision.**
- A fourth session status, `closed`: finished, with nothing imported.
- `isSessionDone(status)` is true for `imported` and for `closed`. It replaced every `status !== 'imported'` comparison.
- `POST /api/sessions/[id]/close`, behind a "Finish review" button with a confirmation.

**Alternatives considered.** None recorded. Two reasons for the shape are written in `src/sync/types.ts`: `closed` is distinct from `imported` "so the sessions list can say so honestly", and the check is a helper "so a new terminal state can never be missed at one of the call sites".

**Consequences.**
- These callers must use the helper: the dashboard's pending count, the sync plan, the review loader, the worker's check for a reusable session, the sessions list, and the import route's 409.
- One direct comparison is deliberate: the session card's label, which has to tell the two finished states apart.
- The dashboard's pending count comes from numbers taken when the session was built, so only importing or closing lowers it.
- Since [#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md) closing also records the rows the owner ignored.

**Sources.** `docs/STATUS.md`, entry "Stuck reviews & recurring pending updates" (2026-07-25); `docs/reference/sync-logic.md`; `src/sync/types.ts`; commit `94f6a8b`.
