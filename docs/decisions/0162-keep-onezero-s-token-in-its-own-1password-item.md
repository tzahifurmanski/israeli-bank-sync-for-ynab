# 162. Keep OneZero's token in its own 1Password item

- **Status:** Amended by [#175](0175-read-each-login-from-its-own-1password-item-in-one-call.md)
- **Date:** 2026-12-19
- **Area:** Credentials and security
- **Amends:** [#89](0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md), [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md), [#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)
- **Since then:** The logins the token is laid over now come from their own items, not the note, and a OneZero login has no other source for its token ([#175](0175-read-each-login-from-its-own-1password-item-in-one-call.md)).

**Context.** A review of YNAB's terms on 2026-12-19 read item 2 of YNAB's API terms ("NEVER ALLOWED to directly request, handle or store credentials associated with users' financial accounts") against what the app does. The user keeps their bank credentials in their own 1Password, and `scripts/migrate-credentials-to-note.ts` gathers them into one secure note before the app runs; the app reads that note at boot. It wrote it in one case only: a OneZero sign-in in the app saved the long-lived `idToken` ([#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md)) and the captured phone ([#89](0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md)) with `writeNote`, which rebuilds the whole note ([#130](0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md)). Every such save wrote every bank password again, unchanged, to save one value the app obtained itself. The owner asked to keep that token apart, so the app never writes the note that holds the passwords.

**Decision.** The app's one write goes to a second secure note in the same vault, titled `<item>-tokens` (`YNAB-Sync-Credentials-tokens` by default; `YNAB_SYNC_OP_ITEM` moves both). It holds one CONCEALED field, `tokens`, with `{ schemaVersion: 1, updatedAt, oneZero: { <itemName>: { otpLongTermToken?, phone? } } }` and nothing else (`src/credentials/op-token-item.ts`).

- At boot the server reads the note, then, only when the note has a OneZero login, the token item with one more `op read`, and lays its values over that login's fields. A missing item means nothing saved yet: the note's own token and phone are used, as before. A malformed item fails the load with a message that says to delete it.
- `updateBankField` accepts only `otpLongTermToken` and `phone` on a OneZero login, and throws for anything else. It writes the token item: `op item create` when there is none, otherwise an in-place `op item edit` of its `tokens` field with the item's JSON on standard input. Two items of that title refuse the save. The dirty-retry path (`persistPendingChanges`, the reload guard) writes the token item the same way.
- `writeNote` stays for the migration script alone, with #130's crash-safe order. The app imports it nowhere.

**Alternatives considered.**

- *Keep rebuilding the note.* It works, but writes every bank password on each OneZero sign-in, for no reason.
- *Edit only the OneZero entry inside the note.* The note's one field is the whole bundle's JSON, so an edit of it still sends every password through the app.
- *Keep the token in a local file.* It would sit outside 1Password, unencrypted at rest, beside `data/`; the token is a ten-year credential.
- *Write the per-item 1Password entries the MCP server reads.* Those are the user's own items, and some deployments do not have them.
- *Remove the token from the note.* The note is the user's, written by the migration script; the app leaves it alone, and the token item simply wins.

**Consequences.**

- The app writes one 1Password item, and only values it obtained itself. A OneZero sign-in never re-sends a bank password.
- Boot runs a second `op read` when the note has a OneZero login. Whether 1Password asks once or twice was not measured before merging; the owner's canary checks it.
- The token item's write is an ordinary edit, not #130's set-aside sequence: a failed edit leaves the previous token in place, and the in-memory value stays dirty for a retry, so nothing is lost.
- `scripts/migrate-credentials-to-note.ts --force` no longer affects the token the app uses, because the token item wins over whatever the rebuilt note carries.
- A change that makes the app write anything else to 1Password needs a new decision.
