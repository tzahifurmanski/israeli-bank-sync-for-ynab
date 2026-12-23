# 176. A card's check is compared again with YNAB when read and reconciled

- **Status:** Active
- **Date:** 2026-12-23
- **Area:** Worker and jobs
- **Amends:** [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md), [#161](0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md), [#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md), [#164](0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md)

**Context.** A card's bill check was frozen when it ran. Its row lists were never matched again ([#161](0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md), [#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md)), because it was compared with YNAB's rows from before its window. A commit used the row ids the check stored ([#164](0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md)). So a row imported or changed after the check stayed listed, the bill kept its old difference, and a row imported after the check could not be reconciled without another bank sign-in.

**Decision.**
- **A card's check keeps its bills.** `source` holds the bills and off-cycle debits beside the rows and directives (`source.bills`, `source.offCycleDebits`). Both are optional, and the schema stays 2.
- **`rematchCheck` compares the bill again.** For a bill check that kept its bills, it works out the lists, the bill fields and the balance again, from the account's whole history. It picks the bills as of the check's own Israel day. The window and the check time stay the check's own.
- **The view always compares a fresh card check again.** `GET /api/reconcile` does it for every fresh card check that has `source.bills`, reading from `YNAB_FULL_HISTORY_SINCE`. A card payment created by a bank import arrives uncleared and moves neither the lists nor the cleared balance. A bank or Max check keeps its trigger: a listed row, or a moved cleared balance. A stale card check, or one stored without its bills, is shown as stored. The accounts are read at once.
- **A card's commit compares again on its own read**, the one the gate judges. It then refuses, in this order: `noBalance`, `expectedMismatch` (the balance, then the bill date), `billRowsChanged` (more rows than confirmed), then the bill gate (`billRowsChanged`, `paymentNotCleared`, `sumMismatch`).
- **What replaced the fixed ids.** The rows to lock come from that comparison. The bill's amount, the exact sum and the confirmed row count guard them. The request carries `expectedRows` and `expectedBillingDate`. A card request without them is refused, except that the count is not needed when there are no rows to lock. Fewer rows than confirmed are accepted, so a second click or a retry works.
- **The cleared route compares again on its own read**, for every basis, before it judges the ids.
- **The bank and Max gate is unchanged.**

**Alternatives considered.**
- Compare a card check again only when a list names a row or the cleared balance moved. Rejected: an imported card payment moves neither, so the page would not show it as a payment to clear. A reconciled row set back to `cleared` moves neither, and is one more row to lock.
- A separate step after an import that rewrites the stored check. Rejected: a second writer of the check file.
- Keep the stored ids as the gate. Rejected: a row imported after the check could never be reconciled without another sign-in.

**Consequences.**
- `GET /api/reconcile` makes one more YNAB read for each fresh card check that kept its bills, each time the dashboard or an account page loads, against YNAB's hourly request limit.
- A click confirms the balance, the bill date and the row count, not the ids. Other rows with the same count and sum would be locked.
- A card check stored without its bills keeps its stored bill, and the bill gate judges its stored ids, as before.
- A check file now holds the card's bills and off-cycle debits. `source`, which keeps them, never leaves the server.
