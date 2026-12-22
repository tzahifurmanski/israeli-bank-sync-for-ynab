# 90. Time every sync run and measure speed changes against a baseline

- **Status:** Amended by [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md)
- **Date:** 2026-11-14
- **Area:** Worker and jobs
- **Since then:** The baseline was taken from real runs, one per scraper version (6.7.1 and 6.13.0), and the benchmark's costs were calibrated from it. Both are in [docs/perf/sync-all-baseline-2026-11.md](../perf/sync-all-baseline-2026-11.md). `npm run logs` now shows a job's report beside its log records, joined by job id ([#170](0170-log-json-records-with-event-names-error-codes-and-traces.md)).

**Context.** A "Sync all" of a nine-account setup takes several minutes, and it was to be made faster. Two changes were proposed: log in once per 1Password item instead of once per account (5 of the 9 accounts are cards on two Isracard logins), and run different banks at the same time. Nothing in the real pipeline measured time. The only estimate came from the write times of untouched session files. They suggested an Isracard login and download take 15–20 s, against the 45 s `SYNC_STAGGER_MS` pause before every same-bank login after the first (225 s per 1-month Sync all), but every session of a job shares one `createdAt` and a reviewed session is rewritten, so those times could not serve as a baseline. The owner also asked that the later changes be justified by measured numbers, not estimates.

**Decision.**
- Every worker run is timed. `src/sync/sync-timings.ts` holds a span recorder. `runSyncJob` records the job, setup and each setup step, every pause, each account, and each fetch window. `runAccountSync` records the account's YNAB history read, matching, and categorize + write.
- A login is split by the scraper library's own progress events into login page (includes Isracard's Cloudflare challenge), sign-in (includes an SMS code), download and close. `ScraperClient.fetchTransactions` takes an optional `onProgress` and subscribes only when given one, and the worker passes it only when it is timing. For an interactive bank, the first two steps are marked as possibly waiting on a person, so their noise is visible in any comparison.
- Each run writes one report to `data/sync-timings/<UTC start>_<job id>.json` (gitignored like the rest of `data/`) through `writeJsonAtomic`. A report stores its spans and time stamps only; it is summarized when read, so a baseline and a later run are summarized by the same code. The worker keeps the newest 100 run files and prints a summary table in the server terminal. A failed write is one diagnostic line, never a failed sync. A spec with no `timingsDir` writes nothing.
- `scripts/sync-timings.ts` lists, shows and compares runs, and builds the baseline (`baseline.json`, the median of chosen runs). Only run-file names are ever pruned or picked as "latest", so the baseline survives.
- The server stamps each job with `startedAt`/`finishedAt` and passes `jobId`, `requestedAt` and `timingsDir` in the JobSpec. An account's terminal event carries its `durationMs`. The /sync screen shows each finished account's time and "Finished in …".
- `src/sync/sync-all-benchmark.test.ts` runs the real orchestrator over a synthetic config shaped like a nine-account setup on six logins, with fake banks on Jest's fake clock, and pins the cost of a 1-month Sync all: 9 logins, 5 pauses, 225 s of pauses. A change to the orchestration updates those numbers in its own diff.
- The speed changes follow in order, each backed by real runs: this change first, then a baseline from normal Sync all runs on it, then one login per credential, then banks at the same time. Each PR carries the baseline and its predicted effect; after each merges, a real run is compared against the baseline and logged.

**Alternatives considered.**
- Timings only as log lines. Rejected: nothing to compare later runs against.
- An external metrics stack (OpenTelemetry or a collector). Rejected: a single-user local tool has nowhere to send them, and a file per run answers the question.
- A baseline reconstructed from session-file times. Rejected: one clock per job and review rewrites make those times wrong (see Context).
- Switching the new behaviour on with a flag and comparing old and new back to back. Rejected: every comparison would cost extra bank logins, and Isracard's block lasts days.
- Starting with the behaviour changes and measuring afterwards. Rejected: the later changes must be justified by measured numbers.

**Consequences.**
- A report names providers, 1Password item names, YNAB account ids and names, window dates and row counts. It never holds a credential or an amount.
- `JobSpec`, `JobState`, `SyncEvent` and `AccountProgress` gain optional fields only; a worker or client without them behaves as before.
- The benchmark's per-bank costs are placeholders until the real baseline calibrates them. Its counts of logins and pauses do not depend on them.
- Comparisons are only fair between runs of the same lookback and accounts. A report records its lookback start for that reason.
- Two clocks, on purpose: "Finished in" on `/sync` is the server's time from the request to the job's end, what the person waited. The report's "Whole sync" is the worker's own job, and its "Start" row is the gap before it, so the screen shows about Start + Whole sync. Compare runs with the report, not the screen.
- Written as 83 in its branch. Renumbered to 90 after PRs #179 to #185 merged as #83 to #89.
