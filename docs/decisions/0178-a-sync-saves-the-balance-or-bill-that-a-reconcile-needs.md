# 178. A sync saves the balance or bill that a reconcile needs

- **Status:** Active
- **Date:** 2026-12-23
- **Area:** Worker and jobs
- **Amends:** [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md), [#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md), [#168](0168-a-balance-check-is-reused-for-a-day-until-a-person-checks-again.md), [#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)

**Context.** A sync signs in to the same banks as "Check balances" and is handed the same balance or bill, and it dropped them. So a person who had just synced and imported had to sign in to every bank a second time only to reconcile.

[#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md) rejected "checking inside a sync" for two reasons: a second sign-in path would break the one-sign-in-per-login rule and the pauses, and a sync should not slow down for a check nobody asked for. Neither holds for what is done here. There is no second path: the sync keeps what its own sign-in already returned, and adds no sign-in, no pause, no bank request and no YNAB read. And the sync compares nothing. It writes one more file per account, and the comparison runs when a screen reads it, which became possible for a bank or Max account with [#161](0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md) and for a card with [#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md).

**Decision.**
- **A sync saves the bank's half of a check** beside each session it writes (`captureForCheck`, `syncedCheck`): the balance or the bills, the rows, their rule directives and YNAB's cleared balance as the job read it at its start. It is the same file a check job writes, still schema 2, marked `savedBy: 'sync'`. Its lists and bill are empty, because nothing was compared yet. A failed or cancelled account, or one with nothing in range, writes no session and keeps its earlier check.
- **The sync's own rows do not change.** A bank's or Max's windows, and every card window but the last, are fetched as before. A card's last window, the one that ends today, is fetched with its own dates and `keepAllRows`. The sync gets that window's rows cut to those dates, without `billingDate`; the check gets all of them and the bills. A row dated outside the window that cannot be read is left out and logged; one inside fails the account, as before.
- **A fresh sync-saved check is always compared with YNAB when it is read**, a bank's or Max's too, whatever its empty lists say. When YNAB cannot be read, the account is "Not compared yet" (`notCompared`), never a match, a difference or a missing balance, unless it is `reconciled` on grounds that need no row.
- **While the sync's rows wait for review, nothing is compared.** The state is `waitingReview` ("Import its rows first") unless the account is still `reconciled` by the rule below, none of the account's YNAB rows are read, and no screen offers a check or a reconcile of it.
- **A sync that finds nothing new leaves `reconciled` alone.** A bank or Max account stays `reconciled` while the balance the sync read, the recorded one and YNAB's are equal. A card stays so while the check, compared again, agrees with the recorded bill and has no row left to lock.
- **"Check balances" stays**, for the accounts with no balance from the last day, read by a check or a sync. An account that waits for review, or was not compared, is neither due nor counted as current. "Check again" stays for the rest.
- **What a reconcile needs is unchanged:** a person's click, the same exact gates and the same refusals.

**Alternatives considered.**
- Compare inside the sync. Rejected: its rows are not in YNAB yet, so the result would be wrong as soon as they are imported.
- Compare in a step after an import. Rejected: it would be a second writer of the check file, and nothing would run when a sync finds no new row.
- Start a check job after each sync. Rejected: that is the second sign-in this removes.
- Fetch a card from the first of the previous month, as a check job does. Rejected: the start date also decides which billing months the scraper library requests. A wider start could put more rows in the sync, and its extra request, if refused, would fail a sync that works today.

**Consequences.** One sign-in now serves a sync and the reconcile after it. The limits:
- **A card's check may not reach the bill before this one.** Its fetch is not widened, and a one-month sync always starts later than a check job would. The check can then miss a row or a payment of that earlier bill and show a difference that is not there. It never shows a false match, because the sum must still equal the bill exactly. The account's page says so beside the difference, and "Check again" settles it.
- **A sync can read as done a few milliseconds before its last check is written**, because an account is reported done first. A page read in that moment shows the older check until its next read.
- **A bank or Max account stays `reconciled` on three equal balances alone.** New rows that cancel out exactly leave it `reconciled` although they are not locked in YNAB. The account's page lists the ones missing from YNAB.
- **Every fresh check a sync saved is one YNAB read each time the dashboard loads**, against YNAB's limit of 200 requests an hour. An account that waits for review costs none.
- **A sync whose check could not be saved still succeeds.** It logs `worker.check_not_saved`, and the account keeps its earlier check.
- `data/reconcile/checks/` now also fills from every sync, with the bank rows of its windows, in plain text like the session files.
