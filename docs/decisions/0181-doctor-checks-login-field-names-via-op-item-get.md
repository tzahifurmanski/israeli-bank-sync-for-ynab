# 181. Doctor checks login field names via op item get

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Product and architecture
- **Amends:** [#149](0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md)

**Context.** Decision [#149](0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md)
limited `npm run doctor` to `op item list`, so a login item with a missing or misnamed field
(such as `card6Digits`) passed the doctor and failed only when the app started.

**Decision.** For each existing login item, `src/launcher/doctor-op.ts` runs
`op item get <item> --vault <vault> --format json` through the bounded `op` runner (`defaultExec`,
120 s, `SIGKILL`) and compares each field's `id` and `label` against what `planCredentialSources`
will ask for. Because `op item get` returns the full item JSON on stdout, `parseItemFieldNames`
parses it through a `JSON.parse` reviver that drops every `value` property before retaining only
`id` and `label`. No field value is kept, printed or logged. The pre-run notice, CLI help,
`README.md`, `SECURITY.md`, `docs/STATUS.md` and `docs/reference/setup-and-integrations.md`
disclose this whole-item CLI read before asking for 1Password approval, and `--no-op` still
skips every `op` call.

**Alternatives considered.**

- **Keep `op item list` only.** Rejected because missing or unmapped fields are common and should
  be caught before `npm run app` starts.
- **Ask `op item get --fields ...` per field.** Rejected because it still returns field values and
  adds per-field calls or fails on the first missing field instead of reporting all missing fields
  at once.

**Consequences.**

- `op item get` brings field values into the runner's stdout buffer briefly before `JSON.parse`
  drops them; users approving 1Password access are told this upfront in the notice and docs.
- Tests with a stub `op` (run by absolute path) verify that no field value reaches either output
  or log records.
- Merged as 180, minutes after another decision with that number
  ([#180](0180-a-failed-account-shows-its-message-next-step-and-code.md)). Renumbered to 181.
