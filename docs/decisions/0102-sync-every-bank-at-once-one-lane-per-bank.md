# 102. Sync every bank at once, one lane per bank

- **Status:** Amended by [#103](0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md)
- **Date:** 2026-11-15
- **Area:** Worker and jobs
- **Amends:** [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#65](0065-allow-a-12-month-lookback-pausing-between-an-accounts.md), [#99](0099-accounts-on-one-bank-login-share-its-sign-in.md)
- **Since then:** The owner's runs took 1m 48.5s (median of 2, `docs/perf/sync-all-baseline-2026-11.md`). The worker now tells /sync which account waits out a bank's pause, after two overlapping pauses left the screen looking idle for 30–40 s ([#103](0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md)).

**Context.** The owner asked for a faster "Sync all" and chose, on 2026-11-14, to run every bank at once, accepting two visible browser windows open together. This is the third change of that work. After [#99](0099-accounts-on-one-bank-login-share-its-sign-in.md), the owner's four real 1-month runs took 3m 16.0s (median, `docs/perf/sync-all-baseline-2026-11.md`). The worker still synced one account after another, so the run cost every bank added up:

- Isracard: two logins of about 28.5 s, the 45 s pause between them, and five account reads. About 1m 43s.
- Visa Cal: two logins (23 s and 13 s) and the 45 s pause. About 1m 22s.
- Hapoalim 4 s, OneZero 5 s, and setup 5.5 s.

The pause guards one bank: Isracard blocks automation by IP for days. Nothing ties one bank's sign-ins to another bank's.

**Decision.**
- Every bank's accounts sync in a lane of their own, and the lanes run at the same time (`runJobBody` in `src/sync/sync-cli-core.ts`). A lane is a bank (`bankOf`): the provider, except that Isracard and Amex are one bank. They share one platform, one login page and one bot score. Lanes start in the order of their first account, so the interactive banks that `orderAccountsForSync` lists first open their windows first.
- Inside a lane nothing changes. Its accounts run one after another in config order. The cards on one login share its sign-in ([#99](0099-accounts-on-one-bank-login-share-its-sign-in.md)). The 45 s pause comes before each further sign-in to that bank and between one account's windows ([#65](0065-allow-a-12-month-lookback-pausing-between-an-accounts.md)), and a rejected Cal sign-in is retried once ([#96](0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md)). One bank never has two sign-ins at once.
- An Amex account after an Isracard one now waits for it and pauses first, as a second Isracard login does. Before this change the two counted as different providers and did not pause. No Amex account is configured today.
- Setup's reads (YNAB history, categories, payees and accounts, the aliases and the ledger) start together. The first one to fail is still the one setup failure.
- A cancel stops each lane at its next check: before an account, or after a pause. The job emits one `cancelled` event, from whichever lane sees the cancel first. `worker-lifecycle.ts` now holds every pending sleep and every account in flight, and a cancel wakes every sleep ([#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)). The forced exit names the account in flight longest.
- One account's failure is still isolated to that account. A lane that throws outside any account (a broken pause) stops only itself. The other lanes run to their end, and then the job rejects with no `all-done`, as a throw did before.
- When several accounts are syncing, the /sync screen reads "Syncing N accounts…".

**Alternatives considered.**
- **A worker process per bank.** The server's rules are built around one worker per job: a job is busy until its child closes ([#76](0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md)), and Chromium is reaped from that one child's reports ([#84](0084-kill-the-browsers-own-process-group-when-the-sync-worker.md)). Lanes inside the one worker keep all of that.
- **A limit on how many banks run at once.** The owner chose every bank. With four banks, the slowest lane sets the time either way.
- **One account at a time, filling each 45 s pause with another bank's account.** This saves about the same for this config, at the cost of a scheduler. Lanes are simpler and also overlap the logins themselves.
- **A lane per provider, Isracard and Amex apart.** Two sign-ins to one platform at the same moment is what the pause exists to avoid.
- **Shortening or dropping the pause.** It is the guard against Isracard's block, which lasts days. It stays.

**Consequences.**
- The calibrated benchmark goes from 3m 23.6s to 1m 50.6s (−46%): setup (5.6 s) plus the Isracard lane (105.0 s). With a Cal retry it goes from 4m 26.6s to 2m 30.4s, and Visa Cal becomes the slowest lane (`src/sync/sync-all-benchmark.test.ts`). The owner's next real run is the check, compared against the four runs after [#99](0099-accounts-on-one-bank-login-share-its-sign-in.md).
- The Isracard lane is now the floor: two logins and the pause between them.
- In a timing report, account and login spans overlap. "Pauses" adds up every lane's pauses, so it can exceed its share of the wall clock. "Whole sync" is still the job.
- The order of events across banks is not fixed. Tests that compare across banks compare sets.
- Two browser windows can be open at once, so a Hapoalim SMS code and an Isracard "verify you are human" check can both wait on the owner.
