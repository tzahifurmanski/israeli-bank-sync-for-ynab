# 66. Treat a OneZero token as single-use: one window and a freshness gate

- **Status:** Superseded by [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md)
- **Date:** 2026-10-01
- **Area:** Providers and patches
- **Amends:** [#22](0022-refresh-an-expired-onezero-token-inside-the-app.md), [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)
- **Since then:** The single-use token was the OTP token. [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) stores the long-lived `idToken` that `/getIdToken` returns instead, which patch hunk 4 reuses, so a sync no longer needs a phone call. The gate below now applies only to a legacy OTP token.
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 131 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** The owner reported that after refreshing the OneZero token, one sync worked and the next said the token had expired. At 6 months, a single sync fetched 35 rows and then failed.

A probe measured the cause. OneZero accepts a long-term token for one login. A fresh token logged in; the same token two seconds later was refused, and no replacement came back. At 6 months OneZero used two fetch windows, which is two logins, so the second always failed. The app had been saving the token correctly all along.

**Decision.**
- OneZero fetches any lookback from 1 to 12 months in one window, which is one login.
- The server tracks whether the stored token is still unused (`web/src/lib/onezero-token-freshness.ts`). An account whose token is spent is not logged in at all. It shows "OneZero needs a new code" with a Refresh token button straight away, while the other accounts sync.

**Alternatives considered.** None recorded. Two follow-ups are recorded as unexplored: the login response carries a `refreshToken` that might renew a session without a phone call, and a window that fails after an earlier one succeeded still discards the earlier rows.

**Consequences.**
- Every OneZero sync is three steps: Sync, Refresh token (a phone call), Sync again.
- The record of which tokens are unused is in memory, so the first OneZero sync after a restart asks for a code.
- A token is counted as spent when the job starts, not when the login happens.
- Token saving was never the fault. Do not "fix" it.
- This is the exception to the six-month cap in [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md).

**Sources.** `docs/STATUS.md`, entry "OneZero asked for a new token after every sync" (2026-10-01); `scripts/probe-onezero-login.ts`; `src/sync/sync-windows.ts`; `web/src/lib/onezero-token-freshness.ts`; commit `ea218a0`.
