# 55. Keep every credential in one 1Password note, read once at boot

- **Status:** Amended by [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md), [#175](0175-read-each-login-from-its-own-1password-item-in-one-call.md)
- **Date:** 2026-07-24
- **Area:** Credentials and security
- **Amends:** [#2](0002-store-all-credentials-in-1password-and-read-them-with-the-cli.md), [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md)
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 32 and not written down at the time. This record is assembled from the sources listed at the end.
- **Since then:** Saving the note now sets the old one aside, creates the new one under its name and only then deletes the old one, so a failed save never leaves the note missing; every `op` call is bounded at 120 s ([#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)). The app no longer reads a note: it reads each login from its own item, still in one call and one approval at start ([#175](0175-read-each-login-from-its-own-1password-item-in-one-call.md)).

**Context.** Before the standalone app, each provider had its own 1Password item and every fetch ran its own `op read`. Those reads were scattered across the scripts, the MCP servers and the web app. Using the web app meant starting a dev server and unlocking `op` by hand first. The sync worker made it worse: it is a detached process with no terminal, so it cannot show a 1Password prompt at all ([#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md)). The owner's definition of done for the standalone app, as kept in the project's working notes, was that it "authenticates to 1Password ONCE … and never touches `op` again until shutdown".

**Decision.**
- One secure note, `YNAB-Sync-Credentials` in vault `YNAB-Automation`, holds a JSON `CredentialBundle` in a concealed field: the YNAB token and every bank's fields, keyed by 1Password item name.
- The server reads it with one `op read` at boot, from `web/src/instrumentation.ts`, into a store on `globalThis`. Concurrent callers share the one read.
- `CredentialsGate` blocks the app until the store is `ready`.
- The sync worker receives the credentials it needs inside the job description on its standard input. It never calls `op`.
- A one-time migration script builds the note from the existing per-provider items.

**Alternatives considered.** The record names two choices without their reasons: a production web app started by `npm run app` and not an Electron app, and a migration script and not a hand-made note. No comparison with other credential stores was recorded.

**Consequences.**
- The per-provider 1Password items must stay. The MCP servers, the fallback scripts and the migration still read them.
- No route returns a credential value, and every value is registered for redaction.
- A value changed in the app, such as a new OneZero token, is written back to the note through standard input and never as an argument. A failed write marks the store `dirty` and offers "Retry save".
- When accounts change, or a password is rotated outside the app, the migration must be run again.
- `YNAB_SYNC_FAKE_CREDENTIALS=1` installs a fake bundle for the end-to-end tests. It must never be set for a real run.
- The migration refuses an item name claimed by two providers.

**Sources.** `docs/STATUS.md`, entry "Standalone app — PR 1" (2026-07-24); `docs/reference/setup-and-integrations.md`, section "Credentials (standalone app)"; `web/src/instrumentation.ts`; `web/src/lib/credentials.ts`; commit `1439f41` (merged 2026-07-25).
