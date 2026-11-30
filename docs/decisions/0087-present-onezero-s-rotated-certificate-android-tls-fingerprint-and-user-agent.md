# 87. Present OneZero's rotated certificate, Android TLS fingerprint and User-Agent

- **Status:** Amended by [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md), [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)
- **Date:** 2026-11-14
- **Area:** Providers and patches
- **Amends:** [#46](0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md)
- **Since then:** [#94](0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) ported the login and `idToken` half of upstream PR 1209 that this decision left out (the follow-up below). [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) took the rotated pair out of `one-zero-client-cert.js`: the patch now loads it from the user's local `config/onezero-client.pem`, so the next rotation means replacing that file, and the JA4 test runs on a throwaway pair.

**Context.** On 2026-11-14 the owner could not refresh the OneZero token. The dialog said "OneZero refused the request and may be blocking automated access — wait a while…". That text is the request step's answer to a 403, a 429 or a non-JSON page, so no phone call was ever placed. A single anonymous `POST /v1/devices/token` (no credentials, no call) through the in-app client reproduced it: `403` and an HTML page. Waiting would not have helped.

Upstream explained it. On PR #1172, whose certificate we carry since #46, one user (2026-10-23) and the maintainer (2026-11-01) both get a 403 with that certificate. Open PR #1209 says Cloudflare in front of `identity.tfd-bank.com` and `mobile.tfd-bank.com` now checks three things. First, the certificate in the current app (4.7.0), which was rotated: ours was issued 2026-08-05, the app's on 2026-10-05, by the same Cloudflare Managed CA. Second, a TLS ClientHello that fingerprints as Android's Conscrypt stack, JA4 `t13d1513h1_8daaf6152771_eca864cca44a`. Third, the app's User-Agent. Measured here on Node 26.4 / OpenSSL 3.6.2: our `https.request` sent `t13d521100_b262b3658495_8e6e362c5eac` (52 ciphers, no ALPN), and #1209's TLS options produce the Android value exactly. No release up to 6.13.0 (2026-11-02) touches OneZero, and none of our six patch hunks is in 6.13.0, so an upgrade would not have helped either.

**Decision.** Port #1209's transport changes (head `5af6496`) into patch hunk 4, and make the in-app refresh use them:
- `lib/scrapers/one-zero-client-cert.js` carries the rotated pair (valid 2026-10-05 to 2027-10-05; checked as a matching pair, same issuer), as plain PEM, plus `ONE_ZERO_USER_AGENT`.
- A new `lib/helpers/android-tls.js` exports `ANDROID_CONSCRYPT_TLS_OPTIONS`. In #1209 these options are private to `helpers/fetch`. Here they are a module of their own so that `src/sync/onezero-mtls-fetch.ts` imports the one copy, as it already imports the certificate.
- `fetchPostWithMtls` spreads those options and gets #1209's 30 s inactivity timeout (a `TimeoutError` whose text classifies as `network`). Its non-JSON error text is unchanged, because `sync-events.ts` matches it.
- `one-zero.js` sends the User-Agent on all 7 identity and graphql calls, and `IDENTITY_SERVER_URL` loses its trailing slash.
- #1209's login and `idToken` changes are NOT ported here (see Consequences).

With the change, the same anonymous `/devices/token` answered `200` with `deviceId` and `deviceToken`.

**Alternatives considered.**
- Waiting, as the message suggested: the refusal is a mismatch, not a rate limit.
- Upgrading to 6.13.0: it has no OneZero fix and would mean re-porting all six hunks.
- A third-party TLS-impersonation client (curl-impersonate and the like): Node's own `https` reaches the exact fingerprint with options alone, with no new dependency.
- Keeping #1209's deflate-compressed certificate: plain PEM is readable in review, and the patch already carried a PEM key.

**Consequences.**
- OneZero rotated the certificate after two months. The current one expires 2027-10-05 and may be replaced sooner. The next rotation will look exactly like this incident ("refused the request"), so check the anonymous `/devices/token` and upstream's tracker before reading it as a block.
- `src/sync/onezero-tls-fingerprint.test.ts` captures the real ClientHello on a loopback socket for both senders (the in-app refresh and the worker's patched `fetchPost`) and pins the JA4. A Node or OpenSSL upgrade that changes the hello turns it red before OneZero does.
- When a release contains #1209, drop the hunk and point the adapter's three imports at upstream's own modules. Upstream keeps the TLS options private, so that step may need a small upstream export or a local copy guarded by the JA4 test.
- Follow-up: #1177 and #1209 report that the `idToken` `/getIdToken` returns is good for about ten years and that the real app reuses it. Storing it instead of the single-use OTP token would end the phone call per sync and supersede [#66](0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md). That is a separate change with its own canary.
