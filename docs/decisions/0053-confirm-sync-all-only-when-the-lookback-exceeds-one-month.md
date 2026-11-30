# 53. Confirm Sync all only when the lookback exceeds one month

- **Status:** Active
- **Date:** 2026-10-03
- **Area:** Web app and review
- **Original title:** Confirm "Sync all" only above 1 month, and only for Sync all (2026-10-03)

**Context.** The owner asked for a confirmation before a full sync when the selected window is more than 1 month, naming the window. `syncMonths` is sticky for the session on purpose (back-to-back syncs keep the same window), so a long window picked for one catch-up stays selected for the next everyday click. A long full sync costs more as the window grows: more visible Hapoalim logins and SMS codes, and more Isracard requests against an IP-level block that lasts days. The OneZero phone call is deliberately left out of the dialog, because OneZero fetches any lookback in one window (`maxMonthsForProvider` = 12), so its one call per sync does not grow with the window.

**Decision.** **Sync all accounts** opens an `AlertDialog` when `months > 1`: the title is "Sync all accounts for the last N months?", the body gives the account count and the costs, and the buttons are Cancel and "Sync N months". The dialog lives inside `Dashboard` (presentational state), so `page.tsx` and the journey store are unchanged, and `onSyncAll` still means "start now".

**Rejected:**
- **Gating per-account sync too:** the request was about a full sync, and a single account at N months is a deliberate, narrow action.
- **Resetting `syncMonths` to 1 after each sync:** that reverses the sticky choice the store documents, and it would still give no warning on the first long sync.
- **A threshold above 1 month:** the owner set it at "more than 1 month".
