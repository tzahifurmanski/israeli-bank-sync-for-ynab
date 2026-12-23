# 168. A balance check is reused for a day until a person checks again

- **Status:** Amended by [#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)
- **Date:** 2026-12-22
- **Area:** Worker and jobs
- **Amends:** [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md), [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)
- **Since then:** A balance a sync read counts as current too, so after a sync the dashboard signs in only for what the sync did not read; an account that waits for review, or that YNAB could not be read for, is left out ([#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)).

**Context.** A balance check was saved to disk but stayed current for 60 minutes only ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)). After that its chip read "Check is over an hour old" and Reconcile was refused, and "Check balances" always signed in to every bank, even minutes after the last check. Working through the differences takes longer than an hour and is done in several visits, so the owner had to fetch every balance again each time. A sync does not behave like that: its rows wait until a person has finished with them.

**Decision.**
- **A check stays current for 24 hours.** `CHECK_FRESH_MS` is a day, and `isCheckFresh` is still the one rule, for the states, the matched-again lists and both reconcile routes.
- **The dashboard signs in only for what is missing.** `planBalanceCheck` finds the accounts with no current check. With some current, the button is "Check balances (N)" over the rest, and "Check all again" sits beside it. With all current it is "Check again". A line gives the time of the oldest check in use. The button waits for the stored results to be read, so a quick click cannot repeat a current check.
- **Each account's page has "Check again"**, a check of that account alone.
- **Nothing checks again by itself.** Each check is a real bank sign-in, so it takes a person's click.
- **The commit gates do not change.** A commit still reads YNAB at the click and needs the exact match ([#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md), [#164](0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md)). The provider's figure may be up to a day old, so a match means "correct as of the check", and the page shows that time.

**Alternatives considered.**
- Change only the dashboard's button. Rejected: the results would still expire after an hour, and Reconcile with them.
- A saved work session for checks, like a review session. Rejected: the check file already holds the result, and row changes are read back from YNAB.
- Keep a check until a person replaces it. Rejected: a balance from last week says little about today, and an old match would keep a green chip.
- Check again automatically after an import. Rejected: it is a sign-in nobody asked for, with its SMS and block risks.

**Consequences.**
- A bank or Max account that gains imported rows after its check can show as off, because the stored balance is older than those rows. A row dated on the day of the check can also be listed as cleared in YNAB and not at the bank. The page says that rows imported since are not in the balance, and points to "Check again".
- A green chip can now rest on a balance read up to a day ago, which [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md) ruled out beyond an hour.
