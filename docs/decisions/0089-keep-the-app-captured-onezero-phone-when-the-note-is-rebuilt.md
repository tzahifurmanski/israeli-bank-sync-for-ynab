# 89. Keep the app-captured OneZero phone when the note is rebuilt

- **Status:** Amended by [#151](0151-a-rebuilt-note-keeps-the-onezero-idtoken-the-app-saved.md), [#158](0158-keep-onezero-s-token-in-its-own-1password-item.md)
- **Date:** 2026-11-14
- **Area:** Credentials and security
- **Amends:** [#22](0022-refresh-an-expired-onezero-token-inside-the-app.md)
- **Since then:** A fresh reading no longer always wins. Once [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) made the saved OneZero token a reusable `idToken`, a rebuild that took the stale per-item token cost a phone call. [#151](0151-a-rebuilt-note-keeps-the-onezero-idtoken-the-app-saved.md) keeps the note's `idToken` unless the per-item entry holds a later one. Since [#158](0158-keep-onezero-s-token-in-its-own-1password-item.md) the app saves the captured phone to its own `<item>-tokens` item, never to the note, so a rebuilt note no longer loses it.

**Context.** On 2026-11-14 the "Refresh OneZero token" dialog asked the owner for the phone
number again, which looked like a missing feature. It was already built. Since #22, a number
typed into the dialog is written to the OneZero item of the credentials note, as the `phone`
field, after a code sent to it checks out. When that field is there, `POST
/api/onezero/otp/request` uses it without asking. The number had gone missing from the note.
The likely cause is `scripts/migrate-credentials-to-note.ts --force`, which CLAUDE.md says to
re-run whenever accounts change. It rebuilt the note from the per-item 1Password entries, which
carry only `email`, `password` and `otpLongTermToken` (`CREDENTIAL_FIELDS`). It wrote the new
note without reading the old one, so every field the app had added was dropped. The other
possible cause is a 1Password save that failed and was never retried before a restart.

The owner first asked for the number to sit in a config file such as `config/provider-rules.json`,
with the dialog saving it there. The security review below rejected that, and the owner agreed.

**Decision.**
- The 1Password note stays the only place the number lives.
- A `--force` migration reads the note it is about to replace, *leniently*, with
  `previousBankEntries` in `src/credentials/migrate-core.ts`. A missing required field, a wrong
  header or an unknown provider does not reject it, because those are common reasons to run
  `--force`. A malformed item is skipped.
- `carryOverPreviousFields` then copies into the new bundle **every** field the old item holds
  that the fresh readings lack. It copies only for an item present in both under the same
  provider, a fresh reading always wins, and a blank value is skipped.
- The migration logs one line per kept field, naming the field and never the value.
- An old note that cannot be read at all, or holds no `banks` object, gets a fixed-text warning
  and is still replaced. Replacing a broken note is what `--force` is for.
- When the request route calls the stored number, it returns `phoneHint`: the last four digits.
  The dialog says "at the number ending NNNN", so the owner can see which phone will ring. The
  whole number never reaches the browser, and a number the user just typed gets no hint.

**Alternatives considered.**
- *A default number in `config/provider-rules.json` (the owner's first idea) or in
  `config/accounts.json`, which the app reads.* A phone number is personal data, and it is
  where the one-time code goes, but it is not a credential: login still needs the email and
  password held in 1Password. In a gitignored file it would still sit in plain text in backups,
  one `git add -f` from a commit. It would also be a second copy that drifts from the note.
- *The dialog saving the number into that file.* The app would become a writer of a file the
  owner edits by hand. That needs the lock and load-before-replace logic of `store-file.ts`,
  and it can still clobber a manual edit. The note already saves the number, encrypted and only
  after a code proves it.
- *An allowlist of app-written fields* (`oneZero: ['phone']`, the first version of this change).
  The simplify review's altitude pass rejected it as a second registry that has to track every
  `updateBankField` write: the next field the app writes would bring the bug back silently.
  Keeping every extra field is safe. Each provider's `CREDENTIAL_FIELDS`, the
  `otpLongTermToken` included, is always read fresh and wins, and a token loaded at boot is
  treated as used anyway (`onezero-token-freshness.ts`).
- *Reading the old note with the strict `parseCredentialBundle`* (also the first version). It
  dropped the phone whenever the old note lacked a field that is now required.
- *Making the migration read an optional `phone` field from the per-item OneZero entry.* That
  would mean editing the entry in 1Password by hand, and `assembleBundle` treats every planned
  field as required.

**Consequences.**
- `--force` no longer resets a note from scratch. A field only the old note holds survives it.
  To drop one, edit the note in 1Password.
- The owner types the number once more. After that it is called without asking, and it survives
  re-migrations.
- Test coverage:
  - `migrate-core.test.ts` covers the carry-over rules and the lenient read.
  - `migrate-cli.test.ts` covers the kept phone, an old note the strict loader would reject, and
    an unparseable and an unreadable note.
  - The route and dialog tests cover the hint.
