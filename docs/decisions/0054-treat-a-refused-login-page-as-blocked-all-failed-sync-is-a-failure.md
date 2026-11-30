# 54. Treat a refused login page as blocked; all-failed sync is a failure

- **Status:** Amended by [#79](0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md)
- **Date:** 2026-10-05
- **Area:** Worker and jobs
- **Original title:** A refused login page is `blocked`; a sync where every account failed is a failure, not "Sync complete" (2026-10-05)
- **Amends:** [#35](0035-run-one-sync-job-at-a-time-a-second-start-attaches.md)
- **Since then:** the 403 this decision attributed to a seven-login IP block was most likely Cloudflare's bot challenge on Isracard's login page, which the library failed on at its first response ([#79](0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md), 2026-10-16). The classification and the "wait" wording still hold for a plain 403/429; a challenge that ran out of time now gets its own sentence.

**Context.** Isracard's IP-level anti-automation block came back as a 403 on `/personalarea/Login` (the library's `navigateTo` error), not the known API 429. The classifier fell through to `unknown`, so `/sync` showed the raw URL and status under a green "Sync complete" with "Review 0 transactions".

**Decision.** A navigation failure with status 403 or 429 (`PAGE_REFUSED`, `src/sync/sync-events.ts`) classifies as `blocked`, and `describeScraperError` replaces the raw text with a sentence that gives the status, rules out the password, and gives the fix (wait; for `ISRACARD_FAMILY`, then one account at a time with a short lookback). It says "The bank" rather than naming the provider, because the row already names the account and the code has no shared provider-label map in `src/sync`. The URL is left out. On `/sync`, a finished job where every account errored uses the existing `failed` hero with "No account synced" and "Back to dashboard"; a partial failure stays "Sync complete".

**Rejected:**
- **Any navigation status → `blocked`:** a 404 means the site changed and a 5xx is an outage. Both keep the raw text, which is the diagnostic.
- **A new hero mode for all-failed:** the `failed` row already fits; only the activity line differs from a lost job ("Sync failed").
- **Showing "Failed" for a partial failure:** the accounts that succeeded have work to review, and the per-row chips already say which account failed.
