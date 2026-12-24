# 1089. A sync runs until Cancel or the app stops

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review
- **Amends:** [#52](0052-add-a-confirmed-cancel-sync-button-defer-pre-start.md)

**Context.** Leaving the sync screen inside the app cancelled the sync, through the effect
cleanup's `cancel()`. A Sync all takes minutes, so a person had to sit on one page.

**Decision.**
- Only `cancel({ evenBeforeStart: true })`, the Cancel button, sends a cancel. The plain
  `cancel()` of the effect cleanup stops polling and sends nothing.
- A return to `/sync` attaches to the job by its id and never POSTs a start, so it cannot sign in
  to the banks again after the job has finished.
- `GET /api/sync/current` names the running job, for a header on every page and for a page that
  did not launch it.

**Alternatives considered.** Re-attaching through the start POST's 409: once the job has finished,
that POST starts a second sync. Keeping the job id in browser storage: nothing is kept there, and
the server already knows the running job.

**Consequences.**
- A person can review and import while a sync runs.
- Returning after a Retry shows the accounts of the retried job only; the others' sessions are on
  the dashboard.
- A job does not survive a restart of the app.
