# Upstream status of the scraper patch

`patches/israeli-bank-scrapers+6.13.3.patch` changes the published `israeli-bank-scrapers`
library (upstream: `eshaham/israeli-bank-scrapers`). This page says, per hunk, whether
upstream has the change yet and when ours can go. The status is as of **2026-12-21**: the
latest upstream release is 6.13.3 (2026-12-09), with no commits after it. Every file a hunk
changes is byte-identical in 6.13.0 and 6.13.3, so the patch moved over unchanged
([#159](../decisions/0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md)), and every
pull request named below was still open on that date. How the hunks work is in
[israeli-bank-scrapers-enddate.md](israeli-bank-scrapers-enddate.md).

| # | Hunk | What it does | Why we need it | Upstream status | Drop it when |
|---|------|--------------|----------------|-----------------|--------------|
| 1, 2 | End date (`helpers/dates.js`, `base-isracard-amex.js`) | Lets a caller cap the fetch at an end date; the library otherwise fetches to today plus one month | Fewer requests and a lower Isracard block risk ([#61](../decisions/0061-carry-scraper-fixes-as-a-patch-on-the-published-library.md)) | Not wanted upstream. Request #1071 was closed as stale ("not planned"), an older PR #560 was closed, and nothing is open | A release ships an end-date option, or never: we keep it |
| 3 | Hapoalim redirect wait (`hapoalim.js`) | Waits up to 120 s for the post-login redirect, so the in-app 2FA flow can finish | The SMS step in a visible browser takes longer than the default | Upstream PR #1182 (a `loginTimeout` option) is open. 6.13.3 leaves `hapoalim.js` alone | A release has `loginTimeout`; then pass it instead |
| 4 | OneZero mTLS and login (`one-zero*.js`, `helpers/fetch.js`, `helpers/android-tls.js`) | mTLS client certificate handling (the certificate and key come from the user's local `config/onezero-client.pem`; unlike #1209, the patch embeds neither), an Android TLS fingerprint, the app's User-Agent, and the `idToken` login | Cloudflare refuses OneZero requests without them ([#46](../decisions/0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md), [#87](../decisions/0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md), [#94](../decisions/0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md), [#119](../decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)) | Upstream PR #1209 is open and unreviewed. It supersedes #1172. #1177 covers the `idToken` login. 6.13.3 leaves `one-zero.js` and `helpers/fetch.js` alone | A release contains #1209. Then also drop the imports in `src/sync/onezero-mtls-fetch.ts` and the certificate-file pin and check (`onezero-client-pem.ts`, `onezero-client-cert.ts`) |
| 5 | Visa Cal wrong password (`visa-cal.js`) | Reads the error off the login frame and reports `INVALID_PASSWORD` instead of a navigation timeout | A wrong password otherwise shows as a raw 30 s timeout ([#96](../decisions/0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md) and the guarded retry that reads it) | Upstream PR #1184 is open. 6.13.3 leaves `visa-cal.js` alone | A release contains #1184 |
| 6 | Cloudflare challenge wait (`base-scraper-with-browser.js`, `navigateTo`) | Waits for Cloudflare's reload instead of failing on the 403 challenge page | Isracard's login page sits behind a challenge ([#79](../decisions/0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md)) | Nothing equivalent. #1186 and #1199 take different approaches. #1159 moves Isracard and Amex to a new API and could make this hunk unnecessary. 6.13.3 leaves `navigateTo` alone; Max's new login opens a JSON address through it, so this wait now covers Max's login too | A release has an equivalent, or Isracard and Amex no longer use the browser login page |
| 7 | Skip the card-balance page (`base-isracard-amex.js`) | Never opens the Isracard/Amex card-balance page after a fetch | One more bot-scored request for data the app never reads ([#97](../decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)) | Nothing upstream. 6.13.3 leaves `base-isracard-amex.js` alone | Upstream makes the balance fetch optional, or the app starts to use balances |
| 8 | Keep Isracard and Amex bills (`base-isracard-amex.js`) | Keeps each card's `billingSum*` figures from the dashboard request already made, and puts every bill seen across the fetched months on the account as `bills`; also keeps the off-cycle debit marker rows (`dealSumType` `T`, which the bill leaves out) as `offCycleDebits` | A card's balance check compares the card company's bill with the account; the library read the sums and dropped them (decision 0163) | Nothing upstream | Upstream returns the bills on its accounts |
| 9 | Keep the Visa Cal card bill (`visa-cal.js`) | Puts the card's own upcoming bill (`nextTotalDebit` and `nextDebitDate` of the card-level frame, never the shared account total) on the account as `bills` | Same; the library used the figure only as a balance (decision 0163) | Nothing upstream | Upstream returns the bills on its accounts |
| 10 | Name a refused first sign-in step (`base-isracard-amex.js`, `login`) | Adds the shape of the `ValidateIdData` answer (empty, no `Header`, a numeric `Header.Status`, no bean) to "unknown error during login", never the bank's text | The library drops the answer, so the failure could not be diagnosed ([#167](../decisions/0167-say-what-isracard-answered-when-its-first-sign-in-step-fails.md)) | Nothing upstream. #1159 keeps this sign-in | Upstream reports the answer itself |

The patch file has ten hunks, numbered as in [its file structure](israeli-bank-scrapers-enddate.md#patch-file-structure). The first row covers two of them, the end-date edits in two files.

## Keeping this table honest

Recheck every row whenever Dependabot proposes a scraper bump, against the upstream pull
requests and the new release notes. A hunk is dropped only after the one-account canary sync
that the bump needs anyway: CI cannot reach a bank, so green CI alone proves nothing about a
hunk.
