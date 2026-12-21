# 162. A balance check reads the Isracard and Amex card list, and a sync never does

- **Status:** Active
- **Date:** 2026-12-19
- **Area:** Providers and patches
- **Amends:** [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md), [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)

**Context.** Patch hunk 7 ([#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)) stopped the library from opening Isracard's and Amex's card-list page after every fetch, because the app read no card balance and each request feeds the bot score. The balance check ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)) then had a reason to read that page, and it refused every `cardList` account instead, so those cards could never be reconciled from the app. The page's figure is the only balance the library offers for them. The wish is to read it for a check, and only for a check.

**Decision.**
- **A flag, set only by a check.** `fetchCardBalances` is `true` only when the job's kind is `check`. It runs from `scripts/sync-cli.ts` through `makeScraperSelector` (both the headless and the interactive scraper), `ScraperClient` and the library options. A sync, including a failed check's Retry sent as a sync, never sets it, and the israeli-banks MCP server never sets it either (it defaults to `false`).
- **Hunk 7 is conditional.** Without `options.fetchCardBalances === true`, `fetchAllTransactions` gets an empty `Map`, as before. With it, the hunk runs one bounded visit: `this.navigateTo(cardListPageUrl, 'domcontentloaded', 0)` (so hunk 6's Cloudflare wait applies, and a retry count can never repeat the request), then the ready-marker wait, then upstream's own `parseCardListBalances`. A bare `page.goto` is never used.
- **The bound.** The whole visit races `cardBalancesTimeout ?? 60000` ms. The scraper's own `timeout` (600 s for Isracard and Amex) does not apply to it. The visit's rejection handler is attached before the race and the timer is cleared in `finally`, so a visit abandoned when the timer wins, and rejecting once `terminate()` closes the browser, is never an unhandled rejection that kills the worker.
- **A failed visit is not a failed check.** Any error or timeout gives an empty `Map`: the accounts carry no `balance`, the check reads `noBalance` ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)), and the rows are unchanged.
- **An outcome, as a code.** The result carries `cardBalancesOutcome` (`loaded`, `refused`, `timeout`, `noMarkers`, `error`) only when the visit ran, and the worker logs `[check] <provider>: cardBalances=<code>` once per check account, a code only ([#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)). Without it a blocked page, which may begin an IP block, and a parse miss would look alike.
- **No date.** `providerBalance` gives `balanceDate: null` for the `cardList` basis: Isracard's date is the next billing date, not an "as of".
- **The refusal goes.** The server no longer refuses a `cardList` account for a check, and the dashboard offers it. The basis stays `cardList`. The library already signs card debt negative, so `providerBalance` takes the figure as is.
- **The maintainer runs a real Isracard and Amex check before merging** (canary C): this is a patch change on a site that IP-blocks automation.

**Alternatives considered.**
- Keep the page off, so Isracard and Amex stay `noBalance` and are refused. Rejected: those cards could never be reconciled from the app.
- Reopen the page on every sync, as upstream does. Rejected: it adds bot score and up to 30 s to every sync for a figure only a check uses.
- A flag on the israeli-banks MCP server. Rejected, as in [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md): an agent never starts a bank sign-in for a check.

**Consequences.**
- Before this change a check never signed in to Isracard or Amex at all. Now each "Check balances" that includes them is a full visible-window sign-in, plus the month fetches, plus the card-list page, on the site whose block lasts days. A `refused` outcome shows only in the worker log, and nothing stops a repeated click. The maintainer chose this: a fresh balance, with the card list read only during a check, never per sync.
- The card-list figure is total credit used (Isracard: frame minus remaining), which can include pending authorisations and unbilled instalments. A mismatch is therefore possible, and it is shown as a mismatch, never closed.
- Upstream's global pattern `(\d{4})[\s\S]*?מסגרת:…נותר לניצול:` fails in two ways. (1) A card block with no "מסגרת:" (a cancelled card) takes the next card's figures, and that next card then gets no balance. (2) Any stray four-digit run before a card's digits becomes the key, so the real card reads `noBalance` while the outcome is `loaded`. The realistic result is a false mismatch or `noBalance`, never a write: a false match needs YNAB's cleared balance to equal another card's figure to the agora. `loaded` with "No balance from provider" therefore means a parse miss, and canary C compares each card's figure with the site by eye. A login with several cards matches each account by its own four digits, and a card missing from the page gets none.
- A `page.goto` navigation timeout (Puppeteer's own 30 s) in the navigate stage is classified `error`, not `timeout`.
- A Cloudflare challenge that never clears reads `timeout`, the same as a slow page: the log cannot show "challenged".
- A Cloudflare challenge that clears near the deadline can read as `noMarkers`, because the markers then have too little time.
- `refused` is keyed on the library's message text, so it would also cover hunk 6's own challenge give-up message. That is unreachable today: the scraper timeout (600 s, and 120 s by default) is longer than the 60 s bound, so the bound always wins first.
- The billing date is not stored as an "as of".
- `patches.test.ts` proves the flag, the route through `navigateTo`, the single attempt and the bound. A scraper bump must keep all of it ([#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)).
