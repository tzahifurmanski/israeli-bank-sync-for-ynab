# 21. Run Hapoalim sync in-app with a visible browser

- **Status:** Amended by [#79](0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md), [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md)
- **Date:** 2026-07-25
- **Area:** Providers and patches
- **Original title:** Hapoalim absorbed into the web pipeline (standalone PR 2, 2026-07-25)
- **Amends:** [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md)
- **Since then:** Isracard and Amex joined the interactive set on 2026-10-16 ([#79](0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md)): their login page sits behind a Cloudflare challenge the user may have to answer, so the same visible-browser client, ordering and banner now serve them too, and the banner names the provider instead of "Bank Hapoalim". "Cancel still group-kills the browser" was wrong: Chromium leads a process group of its own, so the worker's Puppeteer closes it, and since [#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) the server kills that group when the worker closes without having done so.

**Decision:** the spawned sync worker opens a visible Chromium for Hapoalim (second `ScraperClient` with `showBrowser: true` + 10-min timeout, built lazily) instead of throwing `requires2FA`. The detached child shares the macOS GUI session — `detached` only changes the process group, so cancel still group-kills the browser. Interactive accounts are ordered first (`orderAccountsForSync`: the user is present at click time), hapoalim windows are capped at 6 months (each window pops a login), and `/sync` shows an informational banner during connect/fetch. First in-app run IS the device registration; `scripts/fetch-hapoalim.ts` stays as a fallback.
