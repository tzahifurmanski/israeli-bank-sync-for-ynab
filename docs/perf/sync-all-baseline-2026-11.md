# "Sync all" timings: the baseline and a running log

A living record of what a 1-month "Sync all" costs, measured on real runs by the
timer from [decision 90](../decisions/0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md).
Every change meant to make the sync faster cites this file's numbers, and every change that
merges gets one row in [the log](#log). The run reports themselves stay on the machine that ran them
in `data/sync-timings/` (gitignored).

## How to measure

After a change merges, the maintainer pulls, rebuilds (`npm run app -- --build`) and runs one normal
1-month Sync all. Then:

```bash
npx tsx scripts/sync-timings.ts compare             # baseline.json → the latest run
npx tsx scripts/sync-timings.ts compare baseline-6.7.1.json latest
npx tsx scripts/sync-timings.ts baseline <run> …    # rebuild baseline.json from these runs
```

"Whole sync" is the worker's job, from its first setup read to its last session write. The
/sync screen's "Finished in" also counts the ~0.2 s between the button and the worker.

## What was measured

A nine-account setup on six logins, used for the measurements.

| Bank | Logins | Accounts |
|---|---|---|
| Hapoalim | 1 | 1 |
| OneZero | 1 | 1 |
| Visa Cal | 2 | 1 each |
| Isracard | 2 | several cards on each |

Every login opens its own browser, and the worker pauses 45 s before every login to a bank it
already logged in to in this job: 4 Isracard pauses and 1 Visa Cal pause, 225 s in all.

Two baselines, because the scraper library moved from 6.7.1 to 6.13.0 between the runs:

- **`baseline-6.7.1.json`:** the median of 3 Sync all runs on 6.7.1: runs 1 and 2 on
  one day and run 3 on the next. A later run is left out: Visa Cal
  rejected a correct sign-in, and one Visa Cal account failed. That is the case
  [decision 96](../decisions/0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md)
  now retries. Each step is its own median, so the steps do not add up exactly to the total.
- **`baseline.json`:** the one Sync all on 6.13.0 so far (taken right after the scraper upgrade). This is the code the next change is measured against. Rebuild it from every
  6.13.0 Sync all on file before that change's comparison.

## Where the time goes

| Step | 6.7.1 (median of 3) | 6.13.0 (1 run) | Share on 6.13.0 |
|---|---|---|---|
| **Whole sync** | **5m 40.0s** | **7m 06.0s** | 100% |
| Pauses between same-bank logins (5 × 45 s) | 3m 45.0s | 3m 45.0s | 53% |
| Isracard logins (5) | 1m 11.4s | 2m 26.2s | 34% |
| Visa Cal logins (2) | 24.6s | 35.7s | 8% |
| Setup: YNAB budget history, categories, payees, accounts | 6.9s | 7.1s | 2% |
| OneZero login | 4.2s | 4.8s | 1% |
| Hapoalim login | 5.1s | 3.9s | 1% |
| Each account's YNAB history read (9) | 3.3s | 3.3s | 1% |
| Matching and session writes (9) | 0.0s | 0.0s | 0% |

One login, split by the scraper's progress events (the average per login):

| Login | Library | Login page | Sign-in | Download | Total |
|---|---|---|---|---|---|
| Isracard | 6.7.1 | 3.5s | 3.4s | 7.2s | 14.3s |
| Isracard | 6.13.0 | 3.7s | 3.8s | 21.6s | 29.2s |
| Visa Cal | 6.7.1 | 2.7s | 3.5s | 5.7s | 12.3s |
| Visa Cal | 6.13.0 | 3.1s | 3.4s | 11.2s | 17.8s |
| Hapoalim | 6.13.0 | 1.4s | 2.0s | 0.5s | 3.9s |
| OneZero (no browser) | 6.13.0 | | | | 4.8s |

What the numbers say:

- **The pauses and the Isracard logins are 87% of a Sync all.** Setup, the YNAB reads and
  matching together are 4%, so they are not worth optimizing first.
- **6.13.0 made a Sync all 1m 26s slower (+25%).** Isracard's download step tripled: upstream
  raised its rate limit from one 1 s sleep per billing month to a random 2.5–3 s wait before each
  of that month's two requests. A 1-month sync reads 3 billing months, so each Isracard login
  waits about 14 s longer, and today that happens 5 times. This is upstream's guard against
  being blocked, and Isracard's automation block is IP-wide and lasts days, so it is not worth
  patching out. The 6.13.0 canary had already measured it on one account (decision
  [97](../decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md), Consequences).
- **Visa Cal's download step also grew** (5.7 s → 11.2 s per login). 6.13.0 adds one "frames"
  request per card and no sleep, so the cause is not pinned. Two runs agree on it: the canary
  and the Sync all.
- **Hapoalim's sign-in once took 15 s** (6.7.1 run 1) and 1–2 s in every other run. The step
  includes any SMS code, so it is marked as possibly waiting on a person, and the median sets it
  aside.

## What the next two changes should save

The fake-bank benchmark (`src/sync/sync-all-benchmark.test.ts`) runs the real orchestrator with
banks and YNAB that cost the times measured above. It simulates 7m 05.8s for today's 7m 06.0s.
With the same costs:

| | Today | One login per 1Password item | Then every bank at once |
|---|---|---|---|
| Logins | 9 | 6 | 6 |
| Pauses | 5 (225 s) | 2 (90 s) | 2 (90 s, in two banks at the same time) |
| Simulated wall clock | 7m 06s | ~3m 24s (−52%) | ~1m 51s (−74%) |

- One login per item drops 3 Isracard logins (87 s on 6.13.0) and 3 pauses (135 s). A login
  already downloads every card on it, so the one login left costs what one did before.
- Every bank at once then costs setup plus the slowest bank. That is Isracard: two logins and the
  45 s pause between them, about 1m 45s. The pause stays: it is the guard against Isracard's
  block.
- Each prediction is checked against a real run after its change merges, in the log below.

**One login per 1Password item, measured** (after the shared-login change): **3m 16.0s**, the median of 4 runs
(runs 1–4, in the order they ran), against a prediction of 3m 23.8s.

- Every run made 6 logins and 2 pauses, as predicted. The one login left on each Isracard item
  took 28.2–28.5 s (median), as one did before (29.2 s): sharing it costs nothing.
- Each card still got its own rows: the row counts per card matched the baseline's, plus one new
  purchase on each of two cards. Run 3 imported those two, and run 4 matched every row on all
  five cards.
- The run beat the prediction by 7.8 s for two reasons outside this change. OneZero failed
  after 0.2 s in all four runs (a phone-app sign-in had revoked the app's token,
  [decision 100](../decisions/0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md)),
  which saved its 4.8 s login and its account reads. Setup took 5.5 s against 7.1 s, mostly the
  YNAB budget-history read. The two later runs also ran the change that dropped setup's
  0.2 s existing-sessions read, so they are a little faster than the two earlier ones for a
  reason outside this change too. With OneZero back, the prediction holds to within about 3 s.
- The next change, every bank at once, is measured against these 4 runs: before its comparison,
  rebuild `baseline.json` from them (`npx tsx scripts/sync-timings.ts baseline <run> …`).

**Every bank at once, predicted** (decision 102): the benchmark, now with setup's YNAB reads
started together (5.6 s, the budget history), simulates **1m 50.6s** against 3m 23.6s for the
code before it. That is setup plus the Isracard lane: two 29 s logins, the 45 s pause and five
account reads (105.0 s). Visa Cal's lane (81.8 s) and the others fit inside it. On the 4 real
runs above, the same sum is about 5.5 s + 1m 43s ≈ 1m 49s. In a timing report from now on,
"Pauses" adds up every lane's pauses, which run at the same time as other banks' logins.

**Every bank at once, measured** (after the parallel-banks change): **1m 48.5s**, the median of 2 runs
back to back, against a prediction of 1m 50.6s and
3m 16.0s for the code before it (−45%). Since this work started, a Sync all went from 7m 06s
to 1m 48.5s (−75%; predicted −74%).

- Both runs made 6 logins and 2 pauses, and every bank started at the same moment, right after
  setup. The Isracard lane set the time, as predicted: a 28.3 s login, the 45 s pause, a 28.3 s
  login and the account reads, about 1m 43s. Visa Cal's lane ended at about 84 s.
- The runs synced 8 accounts, not 9: one Isracard card with no rows had been removed from
  the config. It cost 0.2 s as a card sharing a sign-in, so the comparison is not skewed.
- The first run took 1m 53.2s because its first Isracard login took 38.4 s instead of 28.3 s.
  The report marks that login as possibly waiting on a person, such as a "verify you are human"
  check. The second took 1m 43.8s.
- Setup took 1.3–2.0 s against 5.5 s. Most of that is YNAB answering the budget-history read
  faster (1.3 s against 4.4 s); starting the reads together saves about 1 s of it.
- OneZero synced again (4.2 s) after a token refresh, so these runs carry the 5 s the
  baseline's failed OneZero did not.
- The two banks' pauses overlapped for 30–40 s, with every account done or queued, and /sync
  said "Starting sync…" throughout. The next change makes /sync show the pause (decision 103).

## Log

One row per change, newest last. "Whole sync" is the median of the runs named.

| Change | Whole sync | Against the baseline | Notes |
|---|---|---|---|
| Timings added, no change to the sync; scrapers 6.7.1 | 5m 40.0s (3 runs) | the baseline | `baseline-6.7.1.json` |
| israeli-bank-scrapers 6.7.1 → 6.13.0 | 7m 06.0s (1 run) | +1m 26.0s (+25%) against 6.7.1 | Isracard download 7.2 → 21.6 s per login, Visa Cal 5.7 → 11.2 s. `baseline.json` |
| One login per 1Password item (shared logins) | 3m 16.0s (4 runs) | −3m 50.0s (−54%); predicted 3m 23.8s | Logins 9 → 6, pauses 5 → 2. OneZero failed in all 4 runs (decision 100), about −5 s. The two later runs also lack the 0.2 s existing-sessions read (the change that dropped it) |
| Every bank at once (parallel banks) | 1m 48.5s (2 runs) | −1m 27.5s (−45%) against the 4 runs above; predicted 1m 50.6s | The Isracard lane sets the time. 8 accounts (one empty card removed from the config). The first run had a 38 s Isracard login that may have waited on a person |
