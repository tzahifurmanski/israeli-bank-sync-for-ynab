# 122. Config errors name the file, the place and the fix

- **Status:** Amended by [#147](0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md)
- **Date:** 2026-11-27
- **Area:** Worker and jobs
- **Amends:** [#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md), [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#76](0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md), [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md), [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)
- **Since then:** `config/accounts.schema.json` accepts only the six providers the app syncs, so an account mapped to any other is an invalid file through this validator, before a sync starts; the worker's refusal stays as the backstop. Its enum message has words of its own (`ENUM_WORDS`), and a short enum always lists its values ([#147](0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md)).

**Context.** The project is about to be published, and a stranger's first failure will almost always be their own configuration. Linear YNA-97 (a follow-up named in [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)) listed how the app reported one:
- A missing or unparseable `config/accounts.json` showed the same "No accounts configured yet". A sync started anyway failed each account as an error of unknown kind, on placeholder accounts named by their ids (`provider: 'unknown'`). Those placeholders were load-bearing: `/sync` maps its planned rows by id, and an account missing from the job stayed "queued" forever.
- `pickAccount`'s refusals ([#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md)), an unresolved rule target and an unsupported provider were all `unknown`.
- A broken rules file made the worker reject before any event. The screen saw only "sync worker exited unexpectedly (code 1)".
- A missing rules file was one line on the worker's stderr, which the app does not show ([#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)).
- The loaders checked a hand-written shape. Their messages carried V8's `JSON.parse` text, which quotes the file around the error, and the rule engines quoted the failing regex. A rule pattern can hold a card number.

**Decision.**
- **One validator.** `src/sync/config-files.ts` reads a live file and checks it against its committed schema (`config/<kind>.schema.json`), with the Ajv options `config-schemas.test.ts` uses, compiled once per process. The web server (the accounts loader, the dashboard's report) and the worker (the rules loaders) both use it.
  - The schemas are loaded with a dynamic `import()` with `with: { type: 'json' }`. A static JSON import does not work here: TypeScript treats the root as CommonJS and refuses import attributes, and Jest deprecates the import without them. The dynamic form works in Jest, tsx, Vitest and webpack.
  - `ajv` moves to the runtime `dependencies` of the root (the worker) and of `web/`, at the same exact `8.20.0`. The lockfile changes only in those two manifest entries.
- **What fails, and what only warns.**
  - A missing file is a state: no accounts, no rules, no renames.
  - These make a file unusable, and the caller gets a `ConfigFileError`: it cannot be read (EACCES now included, which used to be a 500), it is not JSON, or it breaks its schema in any way but an unknown key. Nothing is read in part.
  - An unknown key (`additionalProperties: false`) is a WARNING. The loaders always passed such keys over, and the owner's live files, which nobody but the owner can see, must keep loading. The engines' own refusals still stand: provider rules refuse an unknown rule group, and category rules refuse an unknown key in a rule, as before.
  - The payee-alias store keeps its own lenient reader ([#69](0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md)). An entry it passes over is a warning on the dashboard, and only a file with no usable `aliases` object is invalid.
  - The schemas themselves are unchanged. A side effect: an empty `mappings` list and a non-UUID `ynabAccountId` are now invalid. The test fixtures moved to UUID-shaped ids, and the e2e sentinel file got one synthetic mapping.
- **Messages never carry a value.** A message names the file, at most five JSON-pointer paths with the schema's words ("and N more" after that), and the fix.
  - A JSON syntax error gives a line and column. For V8's unexpected-token error, which gives no position and quotes the text, the position is found as the shortest prefix that fails before its own end.
  - An alias key is a bank description, so it is shown as "(entry N)".
  - Rule-pattern errors (`RulePatternError`) name the rule's place and V8's reason without the pattern, and have no `cause`.
- **A `config` error type**, set only by the app's own producers, never by `classifyScraperError` from a bank's text:
  - `startSyncJob` when `config/accounts.json` is missing or invalid, and when none of the requested ids is in it (until now that was a "done" job with nothing in it).
  - `startSyncJob` for each requested id the file does not contain while others are in it: that account is in the job from the first status response, already failed, and the others sync. Until now it was dropped from the job and `/sync` left its row "queued" forever, including for a second tab attaching to the job.
  - `pickAccount`'s four refusals. Each now says "Edit config/accounts.json: …" and still masks every number to its last 4.
  - An unresolved provider-rule target. It still fails only that provider's accounts ([#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md) item 3).
  - A provider the worker cannot sign in to.
  - The patched library's "OneZero client certificate is not set up" error ([#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md); `unknown` until now). It is the one `config` the scraper classifier names: the app's own text, matched by its anchored prefix and still FIRST, so a word in the user's path never reaches another rule. `startSyncJob`'s check of the file before any OneZero token is taken is unchanged, and now reports `config`.
  - A rules file the worker cannot use. The worker now emits one `job-error` event and exits 0. That line comes before any login, so a worker whose stdout held nothing but `job-error` lines gives its OneZero tokens back on close; any other stdout line, an unparseable, blank or oversized one, or an unterminated tail keeps them spent ([#76](0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md) gave them back only for an empty stdout). A rejection that is not a `ConfigFileError` (a bug) still rejects, and a worker that exits non-zero without a `job-error` is still a worker death.
- **A job-level error.** `JobState.error` is set only by a `job-error` event.
  - The reducer folds the same error into every unfinished account and keeps the job's first verdict: a repeat, a late line or a cancel changes nothing, and it reads no clock.
  - A job that failed before it spawned carries no accounts: the placeholders are deleted. `AccountProgress.name` and `provider` are optional, absent for an account the file does not contain, rather than invented. Nothing but the reducer copies them: `/sync` takes names and providers from its own plan. `mapJobStateToSnapshot` paints every planned row the job does not carry from the job's error, and the status route redacts it.
  - Credentials that are not loaded are a job-level error of type `auth`.
- **The screens.**
  - `/sync` shows a configuration panel: the job's error once, or each account's error grouped by message. Rows carry a short "Configuration error" chip. There is no retry or refresh affordance, because a sync fails the same way until the file is fixed.
  - `GET /api/dashboard` adds `configStatus` (`ok`, `missing` or `invalid`), `configReason` and `configFiles` (every live file's report).
  - The dashboard's empty state tells a missing `config/accounts.json` from one it cannot use. An attention notice appears only for a file that is invalid or has warnings, names only those files, and can be dismissed per browser for exactly that set of problems. A missing optional file is a valid state (no rules, [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)) and never raises it: every file's state is in a collapsed "Configuration files" list under the accounts.

**Alternatives considered.**
- *Fail on unknown keys too (the schemas' full strictness).* Rejected: it could refuse an owner's file that loads today over a key nobody documented. A warning shows the key without stopping a sync.
- *Keep the worker's rejection for a broken rules file and word the worker-death message better.* Rejected: the server would have to guess from an exit code. One event says it exactly and needs no new channel.
- *Keep placeholder accounts but name them better.* Rejected: they made up a provider and a name, and every consumer had to know they were fake.
- *Validate with the schemas compiled to code (Ajv standalone) or a copy of the schemas in TypeScript.* Rejected: a second copy of each schema to keep in step, where the committed JSON is already the source.

**Consequences.**
- CLAUDE.md rule: `config` is set only by the producers above. A new config check goes through `config-files.ts`, and a message never carries a value from a config file.
- A fresh checkout's dashboard shows no notice: its three missing optional files are listed only in the collapsed "Configuration files" list.
- A change to a `config/*.schema.json` now changes what loads at runtime, not only what `config-schemas.test.ts` checks.
