# 100. Accept OneZero's one phone sign-in per account, and say so

- **Status:** Active
- **Date:** 2026-11-15
- **Area:** Providers and patches
- **Amends:** [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md)

**Context.** [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) made the app keep OneZero's long-lived `idToken`. It left one question open: does signing in to the OneZero phone app revoke that token? On 2026-11-15 it did.

The sync-timings records (`data/sync-timings/*.json`) show three OneZero syncs earlier that day, all with no phone call. Then the owner found the OneZero phone app logged out and signed in to it again. The next sync, later that day, failed after 0.145 s. The job state carried the ported `mapIdentityError` text for a refused saved JWT.

`scripts/probe-onezero-login.ts --run` made one login with no phone call. The stored token was the `idToken`, with 3649 days left, and `/sessions/token` answered `401` with `ErrorIdTokenRevoke`. The code was ruled out. The 6.13.0 upgrade (#97) carries the same `login()`. #99 changes only logins that return several cards.

So OneZero keeps one phone sign-in per account. The app's refresh is that sign-in: it registers an Android device, which is why the phone app was logged out. A sign-in on the phone app revokes the app's `idToken` in turn.

**Decision.**
- The app accepts the rule. It does not try to keep both signed in.
- A refused saved token (the library's TWO_FACTOR_RETRIEVER_MISSING, classified `tokenExpired`) now reads: "OneZero signed this app out. The usual cause is a sign-in on the OneZero phone app…" The text comes from `describeScraperError` in `src/sync/sync-events.ts`, and it says a refresh signs the phone app out in turn. The ten-year expiry makes a revocation the realistic cause, and the library reports both under one type.
- The "Refresh OneZero token" dialog says so before the phone call is placed.

**Alternatives considered.**
- Signing in as another kind of client, such as a different `extClientId` or `os` at `/devices/token`, so that both sessions could coexist. Not tried: each experiment costs a phone call, and nothing upstream suggests OneZero allows it. It stays open as research.
- Refreshing automatically after a revocation: impossible, because every refresh needs a code from a phone call.
- Telling a revocation from an expiry by changing patch hunk 4's message: it would move the hunk away from upstream #1209, for a case (expiry) that is ten years away.

**Consequences.**
- After a refresh, OneZero syncs need no call until someone signs in to the phone app. Each such sign-in costs one call on the next sync, and that call logs the phone app out again.
- Using the phone app without a full sign-in (PIN or biometrics in an open session) was not observed to revoke anything. That is untested; the measured case is a full sign-in.
- The evidence trail for a OneZero failure is the sync-timings record (per-account outcome and duration), `GET /api/sync/status?job=<id>` on the running app (the error text), and the probe's `--run` (the error code).
