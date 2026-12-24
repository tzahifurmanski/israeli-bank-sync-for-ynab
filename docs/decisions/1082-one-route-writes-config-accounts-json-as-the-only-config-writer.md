# 1082. One route writes config/accounts.json as the only config writer

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Mapping an account or setting where a login lives in 1Password required hand-editing
`config/accounts.json`. Before any setup or account-management screen can change mappings, the
server needs a safe write path that cannot race with itself or a running sync/check job, cannot
corrupt or overwrite a broken file, and cannot write unvalidated or arbitrary fields.

**Decision.** `POST /api/accounts` (`web/src/app/api/accounts/route.ts`, backed by
`web/src/lib/accounts-store.ts`) is the app's only writer of `config/accounts.json` (and of
hand-edited configuration; the only other config file written by an API route is
`config/payee-aliases.json`, which `POST /api/sessions/[id]/import` updates with learned payee
renames).

- It opens with `requireSameOrigin` and runs inside `observeRoute`.
- The request body is parsed field-by-field (`parseAccountsMutation`), never cast; unknown keys
  and providers outside `SYNC_PROVIDERS` are refused.
- Mutations (`add`, `edit`, `remove`, `setLogin`, `removeLogin`) run under
  `sharedWriteLock('accounts-config')`, refuse while a sync or balance-check job is running (both
  before reading and immediately before writing), and preserve all unedited keys, mappings,
  unknown mapping keys, and `logins` entries in their original order.
- A missing `config/accounts.json` is created by the first `add`; a broken or schema-invalid file
  is never overwritten, and the refusal names the file without quoting any value in the logs.
- The resulting document is validated with `@sync/config-files` (`checkConfigDocument`) against
  `config/accounts.schema.json` and with `planCredentialSources` before `writeJsonAtomic` writes
  it with mode `0600`.
- `loadSyncAccounts` and `loadAccountsConfig` read `config/accounts.json` from disk on each call,
  so the next sync uses the new mappings; the response includes `reloadNeeded` when a new or
  changed login is not in the in-memory credential bundle, or when an edit changes a mapping's
  provider or resolved login name.

**Alternatives considered.**
- Separate REST endpoints per resource (`/api/accounts/[id]` and `/api/accounts/logins`): rejected
  in favour of one route so every `config/accounts.json` mutation shares one parser, lock, job
  guard, and validation boundary.
- Generic config-file writer covering `provider-rules.json` or `category-rules.json`: rejected to
  keep the write surface minimal; no other hand-edited config file is written by an API route.

**Consequences.** Any future screen that manages account mappings or `logins` calls
`POST /api/accounts`. `SECURITY.md` records that `config/accounts.json` is the only hand-edited
config file an API route can write (with `config/payee-aliases.json` noted as the learned-alias
exception), and no other route may write a config file without an explicit decision.
