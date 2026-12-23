# 151. A rebuilt note keeps the OneZero idToken the app saved

- **Status:** Active
- **Date:** 2026-12-15
- **Area:** Credentials and security
- **Amends:** [#89](0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md)
- **Since then:** Nothing rebuilds a note any more: the app reads each login from its own item, and the script this record changed was removed ([#175](0175-read-each-login-from-its-own-1password-item-in-one-call.md)).

**Context.** On 2026-12-15 the owner rebuilt the credentials note with
`npm run setup:credentials -- --force`, to pick up the latest per-item entries. Afterwards the
note's OneZero `otpLongTermToken` was the single-use OTP token the per-item entry had held since
June, long spent. The long-lived `idToken` the note held before was gone, so the next OneZero
sync would need a Refresh token and a phone call.

The in-app Refresh token saves its `idToken` to the note only, through `updateBankField`
([#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md)). The
per-item `OneZero` entry keeps whatever it held before. [#89](0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md)
made every per-item reading win over the old note, on the grounds that a token loaded at boot
is treated as used anyway. #94 made that false: an `idToken` is reusable for about ten years, so
the note's token is the good one and the per-item one is usually stale.

**Decision.**
- `carryOverPreviousFields` (`src/credentials/migrate-core.ts`) keeps the old note's OneZero
  `otpLongTermToken` over the per-item reading when the note's token is an `idToken`
  (`isOneZeroIdToken`) and the per-item token is not an `idToken` issued later.
- Issue time is the JWT's `iat`, read by `oneZeroIdTokenIssuedAt` (`src/sync/onezero-otp.ts`).
  A later per-item `idToken` wins, because `scripts/onezero-get-token.ts` saves a fresh one
  there, and someone who just ran it means to use it.
- In every other case the per-item reading wins, as before: no `idToken` in the note, the same
  token on both sides, any other field, any other provider.
- The kept token is logged like any kept field, `Kept "otpLongTermToken" on OneZero from the
  existing note`, never with its value.

**Alternatives considered.**
- *The note's token always wins.* Simplest, but it would silently discard a fresh token from
  `scripts/onezero-get-token.ts`, and the note's `idToken` may be the revoked one (a sign-in on
  the OneZero phone app revokes it, [#100](0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md)).
- *Write the token back to the per-item entry on Refresh token as well.* The two copies would
  agree, but the web app would gain a second 1Password writer and a second item to keep in step.
  It would also do nothing for a per-item entry that is already stale.
- *A flag to choose which side wins.* One more thing to remember when rebuilding. The issue time
  answers the question without asking.
- *Test whether each token still signs in.* Each try is a real OneZero sign-in, and a rebuild
  must not contact a bank.

**Consequences.**
- Rebuilding the note no longer costs a OneZero Refresh token while the saved `idToken` is good.
- A revoked `idToken` in the note survives a rebuild, unless the per-item entry holds a later
  one. Revocation shows on the next sync as "OneZero needs a new code", as before.
- `migrate-core.test.ts` covers each case, and `migrate-cli.test.ts` covers the whole run. The
  "fresh reading always wins" rule in #89 now has this one exception.
