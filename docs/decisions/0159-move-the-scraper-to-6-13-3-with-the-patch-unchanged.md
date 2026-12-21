# 159. Move the scraper to 6.13.3 with the patch unchanged

- **Status:** Active
- **Date:** 2026-12-21
- **Area:** Providers and patches
- **Amends:** [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)

**Context.** Upstream published `israeli-bank-scrapers` 6.13.1, 6.13.2 and 6.13.3 on 2026-12-09,
from the official registry, with no new install scripts. Dependabot proposed 6.13.0 → 6.13.3 as
one pull request. It passed CI, but it was not a proper move under
[#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md) and
[#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md):

- patch-package applied `patches/israeli-bank-scrapers+6.13.0.patch` to 6.13.3 with only a
  version-mismatch warning;
- the lock file's workspace entry lost the exact pin and read `^6.13.3`;
- the documents still named 6.13.0.

What changed upstream between the two tags (`v6.13.0...v6.13.3`):

- **Max** signs in through its web API (upstream 1241). The old flow filled in the login form
  on `www.max.co.il/login`. The new one opens `onlinelcapi.max.co.il/api/registered/clientcontext`,
  posts `logoff` and then `login` from inside the page, and reads the result codes. A wrong
  password is now `INVALID_PASSWORD` and an expired one `CHANGE_PASSWORD`. Before, a wrong
  password showed no popup the library recognised, and the sign-in timed out on
  `waiting for redirect from …`. A refused or challenged request now throws one of
  `Max API login bootstrap is unavailable or blocked`, `Max API login request failed (N)` or
  `Max API login returned a non-JSON response or challenge`.
- **Mizrahi** gets identifiers that cannot collide, behind a new opt-in feature (upstream 1226).
  The app does not sync Mizrahi.
- `moment` moves to `^2.31.0`; the other commits are upstream's own dev dependencies and CI.

Compared as published (the two npm tarballs' `lib/`), 6.13.3 changes only `max.js`,
`mizrahi.js`, `interface.js` and their tests and types. Every file the patch changes is
byte-identical in both versions. Hunk by hunk:

1–2. The `endDate` edits in `helpers/dates.js` and `base-isracard-amex.js`: left alone; no
  upstream option exists (request 1071 closed as not planned).
3. The Hapoalim 120 s redirect wait in `hapoalim.js`: left alone; upstream pull request 1182
  is still open.
4. OneZero mTLS, the TLS profile, the User-Agent and the `idToken` login (`one-zero.js`,
  `helpers/fetch.js`, and two files the patch adds): left alone; 1209, 1172 and 1177 are still
  open.
5. Visa Cal wrong-password detection in `visa-cal.js`: left alone; 1184 is still open.
6. The Cloudflare-challenge wait in `navigateTo`: left alone, and now also on Max's sign-in
  path, because Max's new login address is opened through `navigateTo`.
7. The skipped card-balance page in `base-isracard-amex.js`: left alone.

Upstream carries none of the hunks, and none of their code moved.

**Decision.**
- Pin `"israeli-bank-scrapers": "6.13.3"` exactly, in `mcp-servers/israeli-banks/package.json`
  and in the lock file's workspace entry.
- Regenerate the patch with `npx patch-package israeli-bank-scrapers` as
  `patches/israeli-bank-scrapers+6.13.3.patch`. Its diff body is the 6.13.0 patch's, line for
  line: seven hunks, none dropped or ported, no file-mode changes. It applies with no version
  warning.
- Take Max's new sign-in as it is. No hunk changes it, and the app's own messages are unchanged.

**Alternatives considered.**
- *Merge Dependabot's pull request as it stood.* It worked, but a patch applied under a version
  warning is the drift the exact pin exists to prevent, and the caret in the lock file would
  let a later `npm install` resolve a version the patch was never checked against.
- *Stay on 6.13.0.* It would avoid the Max login change. It was rejected because Max's
  interactive login page is what upstream moved away from, and the old flow could only report
  a wrong password as a stall.

**Consequences.**
- With the patch reversed, `patches.test.ts` goes red in 58 of its 67 cases. The 9 that stay
  green are the patch-invariant controls named in the technical document (measured
  2026-12-21).
- The merge waits for the maintainer's canary under
  [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md): one account per
  provider on this branch's build, Hapoalim first and Isracard/Amex last. Max needs the
  closest look, since its sign-in is new code: check that it signs in, and that its rows match
  the last 6.13.0 run.
- The three new Max error texts carry no readable wording in `describeScraperError`. Today they
  show as the library wrote them. If the canary or a later sync meets one, give it a readable
  message then, from the measured text.
- `LOGIN_STALLED` (`waiting for redirect from …`) can no longer come from Max. It still comes
  from the other providers' post-login waits, so it stays.
