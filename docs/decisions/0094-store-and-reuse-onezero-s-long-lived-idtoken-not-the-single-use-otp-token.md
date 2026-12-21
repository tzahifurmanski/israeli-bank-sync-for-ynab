# 94. Store and reuse OneZero's long-lived idToken, not the single-use OTP token

- **Status:** Amended by [#100](0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md), [#162](0162-keep-onezero-s-token-in-its-own-1password-item.md)
- **Date:** 2026-11-14
- **Area:** Providers and patches
- **Supersedes:** [#66](0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md)
- **Amends:** [#87](0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md)
- **Since then:** The open question below was answered on 2026-11-15: a sign-in on the OneZero phone app revokes the `idToken` (`ErrorIdTokenRevoke`), because OneZero keeps one phone sign-in per account. [#100](0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md) accepts that and says so in the app. [#162](0162-keep-onezero-s-token-in-its-own-1password-item.md) stores the `idToken` in its own 1Password item, `<item>-tokens`, instead of rebuilding the credentials note.

**Context.** Since 2026-10-01 every OneZero sync needed a phone call ([#66](0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md)): Sync, Refresh token, Sync again. #66 measured the cause correctly. The token the refresh stored, the `otpToken` that `/otp/verify` returns, is spent by its first `/getIdToken`. But the same flow returns a second token. Upstream PRs #1177 and #1209 (head `5af6496`) report that `/getIdToken` answers with an `idToken` JWT whose payload says `tokenType: 'idToken'`, that it is valid for about ten years, and that the OneZero Android app keeps it and calls `/sessions/token` with it on every launch, never repeating the code. #87 left that half of #1209 for a separate change. We had been storing the wrong one of the two tokens.

Measured before building, on 2026-11-14 with `scripts/probe-onezero-login.ts --otp`. It made one phone call, then one `/getIdToken` call and two `/sessions/token` calls from the same `idToken`, five seconds apart. Output was value-free, and nothing was saved. The OTP token is a JWT with `tokenType: 'otpToken'` that expires within a day. `/getIdToken` answered 200 with `idToken`, `status` and `userId`. The `idToken` is a JWT with `tokenType: 'idToken'`, valid for 3650 days. Both `/sessions/token` calls answered 200 with an `accessToken`. One `idToken` mints sessions repeatedly.

**Decision.**
- The verify route (`web/src/app/api/onezero/otp/verify/route.ts`) exchanges the code at once. After `/otp/verify` it calls `getOneZeroIdToken` (`src/sync/onezero-otp.ts`: `/getIdToken` with the bundle's email and password, over the mTLS adapter, value-free errors). It saves the `idToken` in the item's `otpLongTermToken` field through `updateBankField` and answers `reusable: true`. `getOneZeroIdToken` refuses a returned token that is not an `idToken` JWT.
- If the exchange fails, or the item has no email or password, the route saves the OTP token exactly as before, marks it fresh and answers `reusable: false`. The dialog then says the token is good for one sync. `scripts/onezero-get-token.ts` does the same for the per-item entry.
- Patch hunk 4 ports #1209's `login()` change. A JWT whose payload says `tokenType: 'idToken'`, passed as `otpLongTermToken`, skips `/getIdToken` and goes straight to `/sessions/token`, and a login returns the `idToken` as `persistentOtpToken`. #1209's `mapIdentityError` turns an identity-API refusal into a login result instead of a "Cannot read properties of undefined" TypeError. Its `credentials.idToken` variant and public `idToken` field are not ported, because we pass the token as `otpLongTermToken`. The other five hunks are byte-identical.
- `ScraperClient` maps the library's `TWO_FACTOR_RETRIEVER_MISSING` (a refused saved JWT) to the new `ScraperErrorType` `twoFactorRetrieverMissing`, and `classifyScraperError` reads it as `tokenExpired` ("Refresh token") by type, not by sentence. A bare `ErrorInvalidToken` or `ErrorIdTokenRevoke` (a refused opaque token, reported as INVALID_PASSWORD) still matches by text, the only thing that tells it from a wrong password.
- The freshness gate (`web/src/lib/onezero-token-freshness.ts`) now takes the stored token, and `oneZeroTokenState` is its one rule: `reusable`, `fresh` or `spent`. An `idToken` is `reusable`: every sync may log in with it, from boot on, nothing is spent, and two accounts on one item both run. Any other token keeps #66's single-use rules.
- OneZero keeps one fetch window (`maxMonthsForProvider` = 12). An `idToken` no longer needs it, but one window is one login instead of several, and a legacy token still does.

**Alternatives considered.**
- A new bundle field for the `idToken`, passed as #1209's `credentials.idToken`: it needs a second note field, a migration and an MCP change, for nothing. The library tells the two tokens apart by the JWT's `tokenType`, as upstream does for callers that pass `persistentOtpToken` back.
- The `refreshToken` from `/sessions/token`, #66's unexplored follow-up: not needed once the `idToken` is reusable, and the real app does not use it for this.
- Leaving the exchange to the first sync and saving the worker's `persistentOtpToken`: the worker would have to send a credential back to the web process, a new channel for a secret. The verify route already holds every input.
- Failing the refresh when the exchange fails: it costs a second phone call in exactly the cases where the OTP token may still log in once.

**Consequences.**
- After one Refresh token, OneZero syncs need no phone call until the `idToken` expires or OneZero revokes it. Either reads "OneZero needs a new code" with Refresh token, as before.
- A legacy OTP token stored before this change costs one last call: the first refresh after the upgrade replaces it with an `idToken`.
- Never store the OTP token in place of the `idToken`, and never send a stored `idToken` to `/getIdToken`.
- `isOneZeroIdToken` (`src/sync/onezero-otp.ts`) and hunk 4's `isIdToken` are two copies of one test, the payload's `tokenType`. `src/sync/onezero-otp.test.ts` runs the patched library's real `login()` over one token table and fails when the two disagree. Drop hunk 4's login change with the rest of the hunk when a release contains #1209.
- Unknown: whether signing in to the OneZero phone app revokes our `idToken` (`ErrorIdTokenRevoke` exists). If it does, the symptom is one "needs a new code" after the phone app is used.
- Canary (owner): after one Refresh token, two OneZero syncs in a row succeed with no phone call.
