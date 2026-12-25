# 1082. Only POST /api/accounts writes config/accounts.json

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Mapping an account or setting where a login lives in 1Password required hand-editing
`config/accounts.json`. Before any setup or account-management screen can change mappings, the
server needs a safe write path that cannot race with itself or a running sync/check job, cannot
corrupt or overwrite a broken file, and cannot write unvalidated or arbitrary fields.

**Decision.** `POST /api/accounts` (`web/src/app/api/accounts/route.ts`, backed by
`web/src/lib/accounts-store.ts`) is the app's only writer of `config/accounts.json`. It writes no
other config file. The app's other writes to `config/` have their own routes:
`POST /api/category-rules` adds or updates a rule in `config/category-rules.json`
([1086](1086-write-exact-payee-category-rules-from-review.md)), and
`POST /api/sessions/[id]/import` updates the learned renames in `config/payee-aliases.json`.

- It opens with `requireSameOrigin` and runs inside `observeRoute`.
- The request body is parsed field-by-field (`parseAccountsMutation`), never cast; unknown keys
  and providers outside `SYNC_PROVIDERS` are refused.
- Mutations (`add`, `edit`, `remove`, `setLogin`, `removeLogin`) run under
  `sharedWriteLock('accounts-config')`, refuse while a sync or balance-check job is running (both
  before reading and immediately before writing), and preserve all unedited keys, mappings,
  unknown mapping keys, and `logins` entries in their original order.
- A job start reserves its slot and then waits for the same lock before it reads the mappings, so
  a write that passed its job check finishes before the job reads the file.
- A missing `config/accounts.json` is created by the first `add`; a broken or schema-invalid file
  is never overwritten, and the refusal names the file without quoting any value in the logs.
- The resulting document is validated with `@sync/config-files` (`checkConfigDocument`) against
  `config/accounts.schema.json`, whose provider enum is what refuses a provider outside
  `SYNC_PROVIDERS`, and with `planCredentialSources`, before `writeJsonAtomic` writes it with mode
  `0600`. A credential plan refusal names places by position (`/logins (entry 2)`), never a name
  from the file.
- A OneZero token is saved and restored by `itemName` alone, so every mutation is checked, a
  mapping one too: each OneZero login of the result must read from where the current file or the
  loaded credentials already have it, or have no token saved under its name. While the token item
  has not been read, which includes a load with no OneZero account, a new or changed OneZero source
  is refused once: the refusal makes the next credential load read the item, whatever the accounts
  are, so the same request after `POST /api/credentials/reload` is answered from what is saved. The
  route itself never reads 1Password. The names with a saved token are remembered through a failed
  load, so a source that cannot be loaded (a mistyped item) can be corrected through the route; only
  after a restart with such a file is it corrected by hand.
- A OneZero sign-in is held to the same rule from the other side (`web/src/lib/login-source.ts`).
  It carries the login it began with, by name and references. No code is asked for or spent while
  the loaded login is not the one the file names, and the token is saved under the accounts lock,
  only if the file, the loaded bundle and the sign-in still agree. Otherwise nothing is saved, and
  the person signs in again after a reload. `scripts/onezero-get-token.ts` runs in its own process
  and is outside this rule: the login must not be changed while it runs, and the app restarted
  after it, as the script says.
- A file on disk whose credential plan already fails counts as broken: it is refused with 409 and
  left alone, even when the edit would repair it. So is a file that a save would change beyond the
  edit, because a name in it is repeated, a whole-number name comes after another name, or a number has
  more digits than a parsed one keeps.
- A login name that every object inherits (`constructor`, `toString`) is refused, on a mapping and
  on a `logins` entry, because the credential load keys plain objects by it.
- A validator refusal names a `logins` entry, and a name under its `fields`, by position
  (`/logins/(entry 2)/vault`).
- `loadSyncAccounts` and `loadAccountsConfig` read `config/accounts.json` from disk on each call,
  so the next sync uses the new mappings; `reloadNeeded` is true unless the loaded credential
  bundle holds every configured login for the same provider, read from the same references.

**Alternatives considered.**
- Saving each OneZero token with the source it was signed in from: rejected for now, because
  tokens saved before it carry no source and would still be reused.
- Separate REST endpoints per resource (`/api/accounts/[id]` and `/api/accounts/logins`): rejected
  in favour of one route so every `config/accounts.json` mutation shares one parser, lock, job
  guard, and validation boundary.
- Generic config-file writer covering `provider-rules.json` or `category-rules.json`: rejected to
  keep each write surface narrow, with its own parser and checks.

**Consequences.** Any future screen that manages account mappings or `logins` calls
`POST /api/accounts`. `SECURITY.md` records which route writes which config file, and no other
route may write a config file without an explicit decision.
