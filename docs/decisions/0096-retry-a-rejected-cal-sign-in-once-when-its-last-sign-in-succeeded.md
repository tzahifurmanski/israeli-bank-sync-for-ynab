# 96. Retry a rejected Cal sign-in once when its last sign-in succeeded

- **Status:** Amended by [#106](0106-retry-a-cal-dashboard-that-never-loaded-and-say-so.md)
- **Date:** 2026-11-15
- **Area:** Providers and patches
- **Since then:** The same guarded retry also repeats a Cal sign-in whose dashboard never loaded after Cal accepted it, and the rule is now `shouldRetrySignIn` with `RETRY_SIGN_IN_PROVIDERS` ([#106](0106-retry-a-cal-dashboard-that-never-loaded-and-say-so.md)).

**Context.** The third Sync all of 2026-11-14 failed `Cal - 7104 (A)` with "Sign-in failed — wrong username or password". The timing reports show what happened. The page step took its usual 2.8 s, so the form was filled and submitted as usual. Then the sign-in step took 30.1 s instead of 3.5–4.3 s. That is the library's 30 s `waitForNavigation`: after a rejection Cal never redirects, and patch hunk 5 then finds Cal's "שם המשתמש או הסיסמה שהוזנו שגויים" in the login frame. Hunk 5 is the only path to `invalidPassword`, so Cal itself rejected the sign-in. The same saved password had signed in 38 and 15 minutes earlier, and the note did not change in between. So the long fetch was a symptom, and the password was right.

Two causes fit, and the evidence cannot tell them apart. Either the browser sent different text: the library types into Cal's iframe as soon as the `regular-login` element exists and never reads the values back. Or Cal rejected correct details once on its side. This was the login's third sign-in in 40 minutes. Upstream `visa-cal.ts` at HEAD has the same fill-and-submit flow and no fix for either.

**Decision.**
- **One guarded retry.** `shouldRetryRejectedLogin` (`src/sync/sync-events.ts`) holds only when all three are true:
  - the provider is in `RETRY_REJECTED_LOGIN_PROVIDERS` (Visa Cal only);
  - the scraper's error type is `invalidPassword`;
  - the login's last recorded attempt succeeded.

  Then `fetchWindowWithRetry` (`src/sync/sync-cli-core.ts`) waits the same-bank pause (`staggerMs`, 45 s), checks for a cancel, and signs in once more in a fresh browser. A second rejection fails the window with the usual message.
- **Where "last attempt" comes from.** `loadLoginOutcomes` (`src/sync/sync-timings-io.ts`) reads each login's newest finished `fetch` span from the run files in `data/sync-timings/`. The worker loads it once in setup (the `setup.loginHistory` step) and copies it. Every attempt in the job then updates the copy, so a good earlier window counts and a failed repeat turns the next repeat off. No history, or a history that cannot be read, means no retry, never a setup failure.
- **What Cal received.** `login-check.ts` (`mcp-servers/israeli-banks/src/`) watches Cal's login POST (`…/col-rest/calconnect/authentication/login`) through the library's `preparePage` hook. The listeners are passive, with no request interception. Inside the handler it compares the body's string values (JSON leaves at any depth, or form fields) with the saved username and password. Only a yes/no and the response status leave the module. `ScraperClient` adds the result to the scrape result as `loginCheck`, and the worker records it on the `fetch` span as `loginSubmitted`, `loginMatchesSaved` and `loginStatus`. The repeat's `fetch` span and the pause before it both say `reason: 'retry'`, and a summary keeps them apart from the account's usual steps. The pause is the same `sameBankPause` that spaces accounts and windows.

**Alternatives considered.**
- **No retry, only a clearer message.** One attempt per sync is the gentlest on the bank, but the owner would still see a failure for a password that is right. The owner chose the guarded retry.
- **Retry on any `invalidPassword`, without the history guard.** With a password that really changed at Cal, every sync would spend two failed sign-ins and could lock the account. The guard limits that to one extra failed sign-in, once.
- **Retry other providers too.**
  - Each Isracard/Amex sign-in feeds Cloudflare's bot score, and an IP block lasts days ([#79](0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md)).
  - A Hapoalim sign-in sends an SMS.
  - A wrong Max password reads as a stall, not a rejection.
- **Read the fields back before submitting (a new patch hunk).** That would fix only the first cause, and the evidence does not yet favour it. The login check tells the causes apart first, without another hunk to carry on upgrades.
- **Record the lengths of the submitted values.** A length is still derived from the password. The yes/no says what is needed.

**Consequences.**
- A one-off Cal rejection costs about 45 s plus one sign-in (`src/sync/sync-all-benchmark.test.ts`: 10 logins and 6 pauses instead of 9 and 5), and the account syncs.
- If the password really changed at Cal, the first sync spends two failed sign-ins and later syncs spend one each, until the note is fixed.
- A known gap: the history is the timing report, written when the job ends. A worker that dies after a failed repeat (killed on a cancel, stopped after 40 silent minutes, a crash) leaves no report, so the next sync still sees the older success and may repeat once more. A store written at each attempt would close the gap, but this rare case was not worth a new store.
- The history judges the whole window, not just the sign-in: a Cal window that signed in but then failed (an unknown card, say) counts as a failure and turns the next repeat off. That errs on the side of fewer sign-ins.
- The retry itself is never triggered live on purpose: that would need a wrong password and risk a lockout. `src/sync/sync-cli-core.retry.test.ts` covers it.
- How to read the next occurrence:
  - `loginMatchesSaved: false` on the rejected attempt means the browser sent different text. A read-back fix in the library is then worth a patch hunk.
  - `true` means Cal rejected correct details.
  - `loginSubmitted: false` on a good sign-in means the listener cannot see the iframe's request.
  - `loginMatchesSaved: false` on a good sign-in means Cal transforms the body before sending, so the check cannot be trusted.
- Canary (owner): after `npm run app -- --build`, one `Cal - 7104 (A)` sync shows `loginSubmitted: true, loginMatchesSaved: true, loginStatus: 200` on its `fetch` span in the newest `data/sync-timings/*.json`.
