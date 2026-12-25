# 52. Add a confirmed Cancel sync button; defer pre-start cancel only on request

- **Status:** Amended by [#1089](1089-a-sync-runs-until-cancel-or-the-app-stops.md)
- **Since then:** [#1089](1089-a-sync-runs-until-cancel-or-the-app-stops.md): the plain `cancel()` sends nothing at any time, so leaving the screen no longer cancels.
- **Date:** 2026-10-03
- **Area:** Web app and review
- **Original title:** Cancel a running sync with a confirmed button; a pre-start cancel is deferred only when the user asked (2026-10-03)
- **Amends:** [#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md)

**Context.** `/sync` had no way out while a job ran. The server-side cancel (`cancelJob`: group SIGTERM, 5 s SIGKILL; the worker's 1.5 s grace) was complete, but only an in-app navigation reached it, through the `SyncProgress` effect cleanup.

**Decision.**
- **Two steps:** "Cancel sync" → an `AlertDialog` confirm → back to the dashboard with a toast. One click was rejected: a stray click would kill an in-flight Hapoalim 2FA login, and a third "cancelled" screen adds a step without new information (finished accounts' sessions are already on the dashboard).
- **`cancel({ evenBeforeStart: true })`:** if the click lands before `POST /api/sync` returns, the runner POSTs the cancel once the job id arrives. The plain `cancel()` the effect cleanup calls still sends nothing in that window, because a Strict-Mode remount re-attaches to the same job through the 409, and cancelling it there would kill the job the remount is following.
- The button reuses the effect's own cancel fn (kept in a ref), so the unmount that follows sends no second POST.

**Rejected:** a `beforeunload`/`pagehide` cancel (an accidental refresh must still not kill a 2FA login; `sync-cancel.realsync.spec.ts`'s KNOWN BEHAVIOUR test stays).
