# 97. Move the scraper to 6.13.0 and skip Isracard/Amex card balances

- **Status:** Amended by [#159](0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md), [#161](0161-a-balance-check-reads-the-isracard-and-amex-card-list-and-a-sync-never-does.md)
- **Date:** 2026-11-15
- **Area:** Providers and patches
- **Amends:** [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md), [#61](0061-carry-scraper-fixes-as-a-patch-on-the-published-library.md)
- **Since then:** The pin moved to 6.13.3 on 2026-12-21. Upstream changed none of the files the patch touches, so the same seven hunks carry over as `patches/israeli-bank-scrapers+6.13.3.patch`, and Max now signs in through its web API ([#159](0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md)). Hunk 7 now opens the card-list page for a balance check only, bounded at 60 s, through `navigateTo`; a sync still never opens it ([#161](0161-a-balance-check-reads-the-isracard-and-amex-card-list-and-a-sync-never-does.md)).

**Context.** `israeli-bank-scrapers` had been pinned at 6.7.1 (2026-01-30) since [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md). Upstream reached 6.13.0 on 2026-11-02. Dependabot proposed 6.11.0 and 6.12.2 three times (pull requests 102, 118 and 161), and each went red at `npm ci` because neither patch-package patch applied. Linear YNA-72 held the migration. It also held most of the `npm audit` debt: 13 high advisories on 2026-11-15, ten of them in the puppeteer 22.15.0 chain. Upstream had fixes we wanted: the Isracard bot-detection workaround (upstream 1135), the Max login fix (1137) and Visa Cal change-password detection (1068, 1124). It also replaced node-fetch with Node's own `fetch`, moved puppeteer 22 to 24 (Chrome 127 to 148), and added card balances for every card company. Neither OneZero pull request (1172, 1209) is merged, and there is still no `endDate`.

**Decision.**
- Pin `"israeli-bank-scrapers": "6.13.0"` exactly, and carry one patch, `patches/israeli-bank-scrapers+6.13.0.patch`, with seven hunks:
  1–2. `endDate` in `lib/helpers/dates.js`, threaded through by `base-isracard-amex.js`.
  3. The Hapoalim 120 s post-login redirect wait.
  4. OneZero mTLS, the Android TLS profile, the User-Agent and the `idToken` login. In `fetch.js` the plain branch now calls Node's `fetch`, the shape upstream pull request 1209 already has.
  5. Visa Cal wrong-password detection.
  6. The Cloudflare-challenge wait in `navigateTo`.
  7. **New:** `fetchAllTransactions` in `base-isracard-amex.js` never calls `fetchCardBalances`, so it uses an empty `Map`.
- Hunks 1–6 port with context drift only, apart from the `fetch.js` part of hunk 4.
- Hunk 7 exists because 6.10.0 (upstream 1154) opens `/personalarea/cardlist/?WebPage=true` after every Isracard/Amex fetch. That is a bare `page.goto`, outside hunk 6's Cloudflare wait, plus a `waitForFunction` that can wait 30 s before its error is swallowed. It is one more request on a site that IP-blocks us for days, and the app never reads card balances. The owner chose to skip it (2026-11-15).
- Retire `patches/@puppeteer+browsers+2.3.0.patch`. `@puppeteer/browsers` 2.13.2 loads yargs with a dynamic `import()` inside the CLI method, so nothing eager is left to defer. Drop CI's separate "imports on this Node" step, which `patches.test.ts` duplicates, and drop the dead `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD` variable, which puppeteer 24 no longer reads.
- Keep the Max promotion text that 6.13.0 adds to memos (`<memo> | <club>: <amount>`). The owner chose this; no rule or matcher reads Max memos.
- Give upstream's new in-page block error ("Automation detected and blocked by server. Status: N, …") the same readable "wait" message as a refused login page. Its own advice (residential proxies, `showBrowser`) is for library users, not for this app.

**Alternatives considered.**
- *Keep upstream's card-balance page.* It needs no extra hunk, and a failure there cannot fail a sync. It was rejected for the bot score and the possible 30 s wait, because the app does not use the data.
- *Migrate to the `@sergienko4/israeli-bank-scrapers` fork.* It is a browserless rewrite with OneZero built in. It was rejected on 2026-11-15: one maintainer, a non-commercial licence since 10.0, no `endDate`, and a two-SMS Hapoalim enrollment on its main branch.
- *Stay on 6.7.1.* That keeps the advisories and misses the Isracard and Max login fixes.

**Consequences.**
- `patches.test.ts` now runs the real Isracard `fetchData` on a fake page. Without `endDate` it fetches four months; with it, two; and it never opens the card list. With the patch reversed, 31 of its 38 cases go red; the other 7 are patch-invariant controls (measured).
- A child script there must require a file the patch creates by its absolute path. A bare `israeli-bank-scrapers/lib/...` specifier walks up the tree and, in a git worktree, finds the main checkout's patched copy (measured: the client-cert case stayed green with the patch reversed).
- Puppeteer's postinstall is held by npm's allow-scripts, so `npm install` does not download Chrome 148. Before a real sync, run `npx puppeteer browsers install chrome@148.0.7778.97` on each machine.
- Isracard/Amex fetches are slower: upstream waits 2.5–3 s before each month's accounts call and its transactions call, where it waited 1 s on transactions only. Visa Cal sends its frames call once per card.
- Drop hunk 7 if the app ever wants card balances. Drop hunk 4 once a release contains upstream pull request 1209.
- The merge waited on a one-account canary per provider, with Isracard last ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)). It passed on 2026-11-15:
  - Hapoalim, Visa Cal, OneZero and Isracard each fetched the same row count as the 6.7.1 run that morning, and everything matched.
  - Cal's login check stayed `true/true/200`.
  - The Isracard fetch took 29.9 s instead of 14.2 s.
- Check that a new Chrome launches before trusting it: puppeteer's installer judges an install by its executable alone, and here it left a 448 KB Chrome with no `Frameworks/` while exiting 0.
