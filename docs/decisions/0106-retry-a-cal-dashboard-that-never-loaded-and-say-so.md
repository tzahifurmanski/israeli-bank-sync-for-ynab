# 106. Retry a Cal dashboard that never loaded, and say so

- **Status:** Active
- **Date:** 2026-11-16
- **Area:** Providers and patches
- **Amends:** [#96](0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md)

**Context.** A Sync all on 2026-11-16 failed `VISA - 7103 (A)` (login `Visa-Alex`) after 16.9 s, and the sync screen showed only the library's text: "get init data in session storage". It read like a bug in our code. The timing report says otherwise:
- The `fetch` span shows `loginSubmitted: true, loginMatchesSaved: true, loginStatus: 200`. Cal received the saved values and accepted them.
- The text is the description of the library's 10 s `waitUntil` in `VisaCalScraper.getCards()` (israeli-bank-scrapers 6.13.0, `lib/scrapers/visa-cal.js`), reported as TIMEOUT. It polls sessionStorage for the `init` value that Cal's dashboard writes once it has loaded. `getCards` runs inside `fetchData`, which the library starts only after it has judged the sign-in a success. So the password was right, and Cal's dashboard never finished loading.
- The arithmetic fits: about 7 s to sign in plus the 10 s wait is 16.9 s. A normal fetch for the other Cal login takes about 13.5 s in total, so the wait is usually a few seconds and 10 s is not a tight margin.
- `Cal - 7104 (A)` (login `Visa-Sam`) signed in to Cal 45 s later in the same run and synced, so Cal was not down. It was the first such failure in about 15 recorded `Visa-Alex` fetches.
- Upstream, eshaham/israeli-bank-scrapers#1152 (2026-08-07) shows the same signature in more detail. Cal's authenticated path served a stale index whose JavaScript chunks came back as `text/html`, so the dashboard app never started. It fixed itself on Cal's side the next day, with no change to the library. 6.13.0 is still the latest release.

The owner asked for two things: a message that says what happened, and one retry of this failure.

**Decision.**
- **One rule recognises the failure.** `isCalDashboardNotLoaded(provider, message)` (`src/sync/sync-events.ts`) holds for Visa Cal when the library's message is exactly one of 6.13.0's three texts for it: "get init data in session storage" (the measured one), `could not find "init" data in session storage` and "get authorization header with valid token in session storage". All three are reads that run only after an accepted sign-in. The match is exact, not a suffix: another Cal error, "failed to fetch transactions for card … Message: …", ends with the title of Cal's own response, so a suffix rule would let Cal's server text choose the retry (from the PR's security review).
- **A readable message.** `describeScraperError` replaces the library's text with: Cal accepted the sign-in, but its website never finished loading the account afterwards. This is Cal's side, not the saved password, and nothing was imported. It usually passes on the next sync; if it keeps failing, try later. The library's text follows in parentheses, as for other failures. `classifyScraperError` files it as `network`, whether the library reported TIMEOUT or GENERIC.
- **One guarded retry, the same guard as #96.** `RETRY_REJECTED_LOGIN_PROVIDERS` is now `RETRY_SIGN_IN_PROVIDERS` (still Visa Cal only), and `shouldRetryRejectedLogin` is split in two:
  - `retryableSignInFailure(provider, errorType, message)` names the failure: `'rejected'` (`invalidPassword`), `'dashboardNotLoaded'` (`isCalDashboardNotLoaded`), or none. It is worked out once, in `scrapedRows`, where the scrape result is read, and `makeSyncError` carries it on the thrown error as `signInFailure`. That replaces the scraper error type the error used to carry, whose only reader was this guard.
  - `shouldRetrySignIn({ provider, failure, lastOutcome })` holds when there is a repeatable failure, the provider is in `RETRY_SIGN_IN_PROVIDERS` (checked again here, so a failure named elsewhere can never repeat another bank's sign-in), and the login's last recorded attempt succeeded.

  `fetchWindowWithRetry` then waits the same-bank pause, checks for a cancel and signs in once more in a fresh browser, exactly as for a rejection. Its log line says which failure it is repeating.

**Alternatives considered.**
- **Wait longer for `init` (a patch hunk).** The evidence shows the dashboard usually writes `init` within a few seconds, and in #1152 it never booted at all. A longer wait would mostly delay the same failure, and it would be one more hunk to carry on every upgrade.
- **Only a clearer message, no retry.** The owner chose the retry too. Cal had already accepted the password, so a second sign-in carries no lockout risk, and a one-off failure then costs about a minute instead of a failed account.
- **Retry without the history guard.** In an outage like #1152, every sync would spend an extra sign-in and an extra 45 s. With the guard, an outage costs one extra sign-in, once: the failed attempt turns the next repeat off.
- **Retry every Cal timeout.** A navigation timeout during sign-in can be a wrong password that Cal never reported. A repeat there could lock the account. The rule stays on texts that only follow an accepted sign-in.

**Consequences.**
- A one-off failure of this kind costs one more Cal sign-in and one 45 s pause (`src/sync/sync-all-benchmark.test.ts`: 7 logins and 3 pauses, 2m 30.4s, the same as a rejected sign-in), and the account syncs.
- During a longer Cal outage, the first failed sync spends two sign-ins and later syncs spend one each, until a sign-in succeeds again.
- The rule depends on the library's wording. A scraper upgrade that rewords these waits would turn the retry and the message off: safe, since the failure would show its raw text again and retry nothing, but silent. So `src/sync/sync-events.test.ts` reads the installed `lib/scrapers/visa-cal.js` and requires its "session storage" texts to be exactly the three above, each matched by the rule. An upgrade that rewords one goes red there.
- #96's known gap carries over: the history is the timing report, written when the job ends, so a worker that dies after a failed repeat leaves the older success in place.
- Canary (owner): the retry cannot be triggered on demand, since Cal decides when its dashboard fails. A normal Visa Cal sync after `npm run app -- --build` shows the code path is harmless. If the failure recurs, the worker's log has "dashboard never loaded … signing in once more", and the newest `data/sync-timings/*.json` has a `pause` and a `fetch` span with `reason: 'retry'`.
