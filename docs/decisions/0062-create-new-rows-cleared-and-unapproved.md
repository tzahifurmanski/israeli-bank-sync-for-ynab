# 62. Create new rows cleared and unapproved

- **Status:** Amended by [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)
- **Date:** 2026-06-06
- **Area:** Import and YNAB
- **Amends:** [#7](0007-create-new-transactions-uncleared-and-unapproved.md)
- **Since then:** The app now checks whether an account is ready to reconcile, by comparing the provider's fresh balance with YNAB's cleared balance ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)); it still never reconciles, and a person does.
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 30 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** [#7](0007-create-new-transactions-uncleared-and-unapproved.md) created new rows uncleared and unapproved, so the owner would confirm each one inside YNAB. But a row fetched from a bank has already been posted by the bank.

**Decision.** New rows are created `cleared` and unapproved. In the words of the code: "Bank-fetched rows are already posted → import them cleared (ready to reconcile), unapproved (they land in YNAB's Approve queue). Reconciling stays a manual step." This applies to regular rows and to transfers.

**Alternatives considered.** None recorded. The change shipped in pull request 30 with no decision entry and no discussion in the status log. The comment quoted above is the whole record.

**Consequences.**
- The unapproved half of [#7](0007-create-new-transactions-uncleared-and-unapproved.md) still holds: every imported row waits in YNAB's approve queue.
- The matcher treats a YNAB row as pending only when it is uncleared and has no import id. A row this app created is cleared, so it is never mistaken for a pending one.
- A pending row the app updates is marked cleared only when it then reads bank truth ([#43](0043-record-the-bank-amount-in-ledger-entries-clear.md), [#44](0044-pending-updates-write-the-banks-date-and-amount-memo.md)).
- Reconciling the account in YNAB remains the owner's manual step.

**Sources.** `src/sync/matcher.ts`, functions `toYnabTransactions` and `toYnabTransferTransactions`; commit `ff80d01` (2026-06-06).
