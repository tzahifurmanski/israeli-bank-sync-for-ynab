# 99. Accounts on one bank login share its sign-in

- **Status:** Amended by [#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)
- **Date:** 2026-11-15
- **Area:** Worker and jobs
- **Amends:** [#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md), [#65](0065-allow-a-12-month-lookback-pausing-between-an-accounts.md)
- **Since then:** Every bank now syncs at once, in a lane of its own, and Isracard and Amex are one bank for the pause, the grouping this record left for that change ([#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)).

**Context.** A faster "Sync all" was wanted. The baseline ([#90](0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md), `docs/perf/sync-all-baseline-2026-11.md`) showed where a 1-month run's 7m 06s goes on israeli-bank-scrapers 6.13.0. The five 45 s pauses take 53% and the five Isracard logins 34%.

Those five Isracard logins are for two 1Password items: one item holds three cards and the other two. A login already downloads every card on it, and `pickAccount` keeps the one the account maps to ([#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md)). So three of the five logins downloaded data the job already had, and each of them first waited the 45 s pause that [#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md) and [#65](0065-allow-a-12-month-lookback-pausing-between-an-accounts.md) put before every repeat sign-in to a bank. Isracard blocks automation by IP for days, so every sign-in it does not have to see is also less risk.

**Decision.**
- A login is a provider plus its 1Password item, the account's `itemName` or the provider's default (`loginKeyOf`). A provider the worker cannot sign in to has no login, so each of its accounts stays separate.
- The worker keeps each real sign-in's result for the job, by login and fetch window (`sharedSignIns` in `src/sync/sync-cli-core.ts`). When the bank rejects a Visa Cal sign-in and the worker signs in again ([#96](0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md)), the retry's result replaces the rejected one.
- The first account on a login signs in for each of its windows, exactly as before: the same `fetch` span, Cal retry and login history.
- A later account on that login takes each window's result and picks its own card. It records no `fetch` span, so the run counts one login, and a card the login does not return fails only that account without marking the login failed. A failed sign-in fails each of those accounts with the same message and no sign-in of its own.
- The pause rule is unchanged for every sign-in that still happens: before the first account of each further login to a bank, and between one account's windows. A later account on a login makes no sign-in, so it never pauses. Every account on a login has the same windows (the job gives them one start date, and the window cap is per provider), and fetching is an account's first step. So a later account finds every window the first one reached, and where the first one failed, it fails the same way. A window it does not find is a real sign-in: it pauses first, then signs in.
- Accounts are not reordered: the cards of one login sit together in the config, and a later card finds its login's result wherever it sits in the job.

**Alternatives considered.**
- **Fetch once per login and fan the result out to its accounts in one step.** This would restructure `runAccountSync`, which owns each account's fetch, matching and session write. Sharing the result below it keeps each account's own events, errors and session file as they are.
- **Sharing at the scraper port, with every account still calling it.** Every later account would then record a `fetch` span. That counts logins that never happened, and a later card's mismatch would mark the login failed, which switches off [#96](0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md)'s retry.
- **Grouping Isracard and Amex as one bank for the pause.** They share a platform, but no Amex account is configured, so this was left for the change that runs banks in parallel.

**Consequences.**
- A nine-account setup goes from 9 logins and 5 pauses to 6 logins and 2 pauses. The calibrated benchmark goes from 7m 05.8s to 3m 23.8s (`src/sync/sync-all-benchmark.test.ts`), and the next real run is the check (`docs/perf/`).
- OneZero is unchanged: the server gives a fresh single-use token to only one account per item before the worker starts (`takeOneZeroTokens`), and the reusable idToken lets every account run ([#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md)).
- Two accounts of one provider with no `itemName` now count as one login. Tests that mean two logins give each account its own item.
- A later account's YNAB reads, matching and session write are unchanged, and its time on the /sync screen is just those (under a second).
