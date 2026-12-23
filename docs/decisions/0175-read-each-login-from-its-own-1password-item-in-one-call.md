# 175. Read each login from its own 1Password item, in one call

- **Status:** Active
- **Date:** 2026-12-23
- **Area:** Credentials and security
- **Amends:** [#55](0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md), [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md), [#162](0162-keep-onezero-s-token-in-its-own-1password-item.md)
- **Since then:** The note's code, its migration script and `npm run setup:credentials` were removed on the same day, once the read below had started the app and synced every account of a real setup. Going back is now a checkout of the earlier commit.

**Context.** [#55](0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md) put every credential in one generated note, so that the app starts with one `op read` and one approval. The price was copies. A person's real login sat in their own vault, a second copy sat in an item the setup script read, and a third sat inside the note. A changed password had to be changed in each, and nothing said so when one was missed. The owner asked to keep only the original.

The copies bought no protection either. `op` asks the 1Password app for approval, and one approval opens the whole account to that terminal session, so a separate vault is not a boundary for a program running as the same user. Only a service account can be limited to some vaults, and it cannot read a Private vault.

What made the note necessary was that one `op read` returns one field. Measured on 2026-12-22 and 23 with op 2.34.1 and 2.44.0:

| Way to read | Time |
|---|---|
| One `op read` | 1.4 s |
| Six `op read` calls, one after another | 8.5 s |
| One `op inject` with 14 fields of 7 items, op's cache on | 0.9 to 1.0 s |
| The same with `OP_CACHE=false` | 2.2 to 3.0 s |

**Decision.** At start the server reads `config/accounts.json`, plans one reference per field, and resolves them all with one `op inject`.

- **Where a login is.** An optional top-level `logins` map in `config/accounts.json`, keyed by the account's `itemName` (or its provider's default item name). Each entry has an optional `vault`, `item` and `fields`, each a name or an ID, and each on its own: logins may be in any mix of vaults. With no entry, a login is the item named after its key, in the app's vault (`YNAB_SYNC_OP_VAULT`), with the field names of `CREDENTIAL_FIELDS`. `itemName` stays the key of the bundle, the token item, the freshness rule and the sign-in lanes, so none of those changed.
- **A mistake in `logins` stops the start.** A key no account uses, an unknown key inside an entry, or a field the provider does not have is an error that names it. Passing over it would read the default item, which can be a stale copy.
- **One call, all or nothing** (`src/credentials/op-inject.ts`). The template goes in on standard input and holds references only. Each value is taken between two marker lines with a random ID made for that call, so a value holding quotes, braces, a reference or a line break arrives as it is. `op` exits 1 and prints nothing when any reference is missing, and names it.
- **`--in-file /dev/stdin`.** Plain `op inject` refuses the input Node gives it ("expected data on stdin but none found"): `execFileSync` connects a socket, and `op` looks for a pipe.
- **OneZero's token** still comes only from the `<item>-tokens` item ([#162](0162-keep-onezero-s-token-in-its-own-1password-item.md)), always in the app's vault. When only that item is missing, the read is repeated once without it, and OneZero then asks for one sign-in.
- **The YNAB token** is `ynab_api_token` in the app's vault, or where `YNAB_TOKEN_REF` points.
- The fallback scripts and the bank MCP server follow the same `logins`.

**Alternatives considered.**

- *Keep the note and rebuild it after each password change.* That is the duplication itself.
- *`op item get -` with a list of items.* With one bad ID it printed the rest and exited 0, so the app would have to notice what is missing, and it loads whole items, notes and history included, where the app needs two or three fields.
- *One `op read` per field.* 15 fields take about 20 s.
- *The 1Password SDK* (`secrets.resolveAll`). A new runtime dependency at version 0, for what one CLI call does.
- *Move the OneZero token into the login item.* The app would then rewrite the person's own login on each sign-in, and an item edit through the CLI drops a passkey.

**Consequences.**

- A changed password is changed in one place. The app reads it at the next start.
- An item moved to another vault gets a new ID. A login set by ID must then be updated, and the error says so.
- An account added to `config/accounts.json` needs a restart, because its login is read at start.
- `op` 2 names are refused when they hold characters outside its reference syntax (`&`, for example); those need the ID.
- The app holds a login only when a configured account uses it.
- The note and its migration script are no longer read or needed. Their code stays for one release, so that going back is running the previous build.
