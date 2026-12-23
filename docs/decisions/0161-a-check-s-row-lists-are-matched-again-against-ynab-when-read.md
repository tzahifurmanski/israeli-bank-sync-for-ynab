# 161. A check's row lists are matched again against YNAB when read

- **Status:** Amended by [#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)
- **Date:** 2026-12-21
- **Area:** Worker and jobs
- **Amends:** [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md), [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)
- **Since then:** A fresh card check that kept its bills is compared again too, its bill included; its view does so on every read, and the cleared route compares any check again before it judges the ids ([#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)).

**Context.** A balance check ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)) matched the bank's rows with YNAB's once, in the check job, and stored the four row lists. The account page and `GET /api/reconcile` showed those lists beside YNAB's cleared balance read now. In the owner's first real reconcile (canary B, 2026-12-21) a bank account was off by four rows the bank had posted after the last sync. The owner synced and imported them; the balance then matched, but the page still listed the four rows as "At the bank, not in YNAB", so it counted them as rows that differ (a warning on Reconcile), and "Reconcile all matching" ([#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)) skipped the account. Only another check, another bank sign-in, cleared the lists.

**Decision.**
- **A check keeps the rows it compared.** `buildReconcileCheck` stores the fetched provider rows and, index-aligned, the rule directive each was matched under (`ReconcileCheck.source`). A check stored before this has no `source` and is read as it was.
- **The view matches them again.** `buildReconcileView` (`web/src/lib/reconcile-status.ts`) runs `rematchCheck` (`src/sync/reconcile-check.ts`): the same exact-tier matching as the check, the stored rows under their stored directives, against the account's YNAB rows read now (from the window start minus `HISTORY_LOOKBACK_DAYS`) and the ledger as it is now. The balance, the window and the check time stay the check's own; only the four lists and the transfer count are new.
- **Only when the lists could have changed.** It reads YNAB's rows for an account only when its check keeps rows, is fresh (`isCheckFresh`; a stale check cannot be reconciled) and either lists a row or the account's cleared balance has moved since the check. Otherwise the stored lists stand, with no extra YNAB read.
- **A failed read keeps the stored lists.** The view still answers; the log line says the rows were not matched again and names no value.
- **The bank rows never leave the server.** The view drops `source` from every check it returns, so neither the page nor the review MCP server receives them.
- **The page follows.** A row marked uncleared or cleared on the page now drops off after the refetch; the note about changed rows shows only while a changed row is still listed, which means the lists could not be matched again.

**Alternatives considered.**
- Ask for another check after an import. Rejected: each check is a bank sign-in, which feeds the bank's bot score, and Cal's pause makes it minutes long.
- Hide the lists once YNAB has changed since the check. Rejected: the person loses the rows that explain a remaining difference.
- Match again on every read. Rejected: one more YNAB read per checked account on every dashboard load, against YNAB's hourly request limit, when nothing could have changed.
- Resolve the provider rules again at read time. Rejected: the stored directives are what the check matched under; a rule edited since then is picked up by the next check.

**Consequences.**
- A check file under `data/reconcile/checks/` now holds the window's bank rows (dates, amounts, descriptions, identifiers), in plain text like a session file.
- `GET /api/reconcile` makes one more YNAB read for each account whose fresh check lists rows or whose cleared balance moved, and reads the ledger once when it does.
- The reconcile commit is unchanged: its gate is the four balances and freshness, never the lists ([#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)).
