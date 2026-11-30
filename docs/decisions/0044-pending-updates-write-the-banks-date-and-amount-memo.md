# 44. Pending updates write the bank's date and amount; memo starts from YNAB

- **Status:** Active
- **Date:** 2026-09-27
- **Area:** Import and YNAB
- **Original title:** A pending update writes the bank's date and amount; the row's memo starts from YNAB's (2026-09-27)
- **Amends:** [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)

**Context.** Owner-reported: the bank's 2026-08-02 −2,875 payment was matched to a scheduled YNAB row dated 08-01 and imported as a pending update, yet the YNAB row kept 08-01. `toYnabUpdateTransactions` sent only payee/category/memo/approved; only transfer updates (`toYnabTransferUpdates`) carried the bank's date and amount. Nothing recorded a reason for the gap — the only documented constraint was about splits. Separately, the update overwrote whatever memo the owner had written in YNAB with the bank's text, and review never showed the YNAB memo.

**Decision.** (1) Every pending update whose YNAB row is not a split carries `date` + `amount` from the bank (`bankTruth`, shared with the transfer builder). Existing splits get neither (YNAB ignores both — measured) and split conversions get neither (their lines must sum to the CURRENT YNAB amount). (2) A pending row's memo starts from the YNAB memo when it has one, else the bank-side memo, which is kept as `bankMemo` and offered one click away in review. (3) The update sends `memo` only when the final memo differs from YNAB's; `null` clears it. Rows written before `bankMemo` existed are upgraded once on read (`healLegacyPendingMemos` in `readSession`): their empty memo only meant "the bank had none", so it takes the YNAB memo rather than wiping it. Healing at the one read path (not special-casing the route and the UI) keeps `provider.memo` out of the builders entirely — the /simplify pass caught that a route-side special case still let the raw bank memo leak back over the YNAB memo.

**Interaction with #43.** An `uncleared` non-split, non-locked pending update now always reads bank truth afterwards, so `withClearedWhenBankTruth` marks it cleared (before, a fuzzy- or ±3-day-matched row stayed uncleared). On the next sync the YNAB row reads the bank amount the ledger recorded, so even a legacy key-only entry settles. The off-amount reconciliation residual #43 accepted now arises only for splits and locked rows.

**Why the ledger needs no change.** `providerKey` already excludes the amount precisely because correcting a pending row's amount to bank truth is what a reconciliation does.

**Test double.** `FakeYnab`'s `ignoreSplitOnCompositeIds` used to drop date/amount on every update to a scheduled-occurrence id, which is stricter than YNAB (the 2026-09-02 Max canary proved an amount/date update lands on one) and would have hidden a regression; it now drops them only with a split conversion.

**Locked rows get no bank truth either** (security review of #112, MEDIUM). `categoryLocked` covers splits AND unassignable-category rows (`isLockedSplit`), and a scheduled-occurrence split can arrive without its `subtransactions`, which `isSplitTransaction` alone would miss. YNAB would ignore the date/amount there, and the row would be cleared at its old amount.

**One rule, `writesBankTruth`** (local `/code-review` of #113). Both builders and the review preview (`pendingCorrection`) take their verdict from it. It also requires the row to be `uncleared`: the import-id re-offer path sends cleared/RECONCILED rows, and its legacy date-only tier exists to respect an amount the user edited in YNAB, so overwriting there would revert a deliberate edit or move a reconciled balance. The same review found the transfer builder still wrote bank truth on a locked row, and the preview disagreed with it. Older sessions get today's memo default in full (their memo was bank-seeded, so keeping it still overwrote the YNAB note). The YNAB memo is offered first in the hint. "use" no longer blur-commits the draft.

**Accepted risks (security review of #112 + /code-review of #113), follow-up candidates:**
- **LOW: empty category snapshot.** With no snapshot, `isLockedSplit` deliberately does nothing, so a scheduled-occurrence split that arrived without its lines is not locked and gets bank truth + cleared at its old amount. This needs both a failed categories fetch at sync time and such a split.
- **MEDIUM: a wrong fuzzy match now rewrites a YNAB row.** The payee-based pending tiers (±3 days, exact or ±₪5 amount) can pair the wrong rows. The update then writes the other transaction's date and amount and clears the row, and bulk "Approve All" can do it unseen. Before, only payee/category/memo moved. The review's "was" markers make it visible per row. A real guard needs the match tier on the pending row: bank truth only for exact tiers, or rows whose values will change kept out of bulk approve.
- **LOW: a provisional amount can be locked in.** A foreign-currency charge fetched before it settles writes its provisional amount and clears the row. The ledger then matches the pair at priority 1.5, and the restatement tier only repairs ids this pipeline wrote, so the settled amount is never written. Before, the row kept its own amount and stayed uncleared.
- **LOW: the legacy heal undoes a deliberate memo clear** on a pre-`bankMemo` row. It errs toward keeping data.

**Not done.** Already-reconciled rows (such as the 08-01 row) are matched by the ledger and never re-offered, so their dates are fixed by hand in YNAB.
