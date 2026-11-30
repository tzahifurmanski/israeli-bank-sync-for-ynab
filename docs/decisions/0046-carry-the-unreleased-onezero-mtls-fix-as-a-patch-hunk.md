# 46. Carry the unreleased OneZero mTLS fix as a patch hunk

- **Status:** Amended by [#87](0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md), [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)
- **Date:** 2026-09-27
- **Area:** Providers and patches
- **Original title:** Carry the unreleased upstream OneZero mTLS fix (PR #1172) as a patch hunk on the pinned 6.7.1; classify a bot wall as `blocked` (2026-09-27)
- **Since then:** The in-app token refresh has presented the same certificate since 2026-09-30 (pull request 121), so the "not yet covered" remark below is out of date. Since ~2026-10-21 Cloudflare refuses this certificate: the hunk now carries the app's rotated one (2026-10-05 to 2027-10-05), its Android TLS fingerprint and its User-Agent, ported from upstream pull request 1209 ([#87](0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md)). Since 2026-11-27 the patch carries no certificate or key at all: they are read from the user's local `config/onezero-client.pem`, so the "patch contains a PEM private key" consequence below no longer holds ([#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)).

**Context.** OneZero sync failed with `invalid json response body at …/v1//getIdToken … "<!DOCTYPE "…`. Probes: every OneZero host (identity, mobile graphql, www) answers `403 text/html` from Cloudflare, with or without the double slash, under any User-Agent; real Chrome loads the marketing site from the same IP. Upstream issue #1144 traces it to Cloudflare requiring the OneZero Android app's mTLS client certificate (since ~2026-08-16). The fix is upstream PR #1172. It is open and unreleased; 6.12.1's `one-zero.js` is identical to ours.

**Decision.** (1) Port #1172 into `patches/israeli-bank-scrapers+6.7.1.patch`: the cert module, `fetchPost`/`fetchGraphql` `clientCert` via `https.request`, and the cert on all 7 OneZero calls. The certificate is the app's own, identical in every install, and identifies the app rather than a user; it is valid to 2027-08-05. It was copied verbatim from the PR and validated as a matching pair. (2) An HTML-instead-of-JSON failure classifies as `blocked`, with a readable provider-named message and a "Blocked or rate-limited" chip — it had been pinned as `unknown` on the assumption it meant an outage.

**Why a patch hunk, not an upgrade or a fork dependency.** No release contains the fix. A git dependency on the fork would unpin the version and orphan the three existing hunks, which are written against 6.7.1's compiled output. A hunk is removable in one step when upstream ships.

**Consequence.** The patch now contains a PEM private key; secret scanners will flag it, and that is expected (see the PR). The in-app OTP refresh (`src/sync/onezero-otp.ts`) is not yet covered. When upgrading past a release that contains #1172, drop this hunk.
