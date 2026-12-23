# 164. A card is reconciled up to its bill, after its payment is cleared

- **Status:** Amended by [#176](0176-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)
- **Date:** 2026-12-22
- **Area:** Worker and jobs
- **Amends:** [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md), [#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md)
- **Since then:** The stored ids are no longer the gate of a check that kept its bills: a commit compares the check again on its own read, and the request confirms the balance, the bill date and the row count ([#176](0176-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)).

**Context.** [#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md) made a card's check read-only: it compared the card company's bill with YNAB's rows up to that bill, and the commit route refused a bill check until the commit existed. Building the commit met a second finding. A real check showed card payments created from the bank stay `uncleared` on the card's side, so no card could match: the rows up to the bill never added up to it, because the payment that settled an earlier bill was not counted. A person reconciling a card in YNAB clears that payment first; the app had no way to.

**Decision.** A bill check commits, and a payment its bill waits for is cleared first, building on the read-only bill check (public pull request `PR #44`).

- **Payments to clear.** A `uncleared` payment transfer on the card's side counts for a bill when the rows up to the bill, plus those payments, equal the bill (`pendingPaymentsMilli`, `paymentsToClear` in the check). The page lists them under "Card payments to clear", each with Mark cleared; the cleared route accepts those ids while each is live `uncleared`, as it accepts a listed row. They are listed also when the chosen bill does not match, so a person sees what is missing.
- **The bill gate** (`planBillReconcile`). A bill check never uses the cleared-balance gate: `cleared_balance` is not part of it. The commit runs every refusal up to `expectedMismatch`, reads the account's whole history (`YNAB_FULL_HISTORY_SINCE`), then refuses, in order: `billRowsChanged` when a stored row is missing, deleted, of another amount or, for a bill row, live `uncleared`; `paymentNotCleared` when a payment is still `uncleared`; `sumMismatch` when the `reconciled` rows (less those a later bill reconciled), the bill's rows and the payments do not equal the bill exactly. A split parent counts once.
- **Done rows.** A stored row already `reconciled` at its stored amount is done: it counts through the reconciled sum and is left out of the PATCH. A second click, or a retry after a run that stopped part-way, answers 200 with `reconciled: 0`.
- **The write and the record.** The PATCH is the verified, chunked `{ id, cleared }` of [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md): the bill's rows, then the payments. The record carries `billingDate`, and a bill check counts as `reconciled` only with one. `billCommitUnavailable` is gone.
- **The screen.** Reconcile shows for a matching bill check, with the confirm "Reconcile {n} rows up to the {d MMM} bill? They lock in YNAB." "Reconcile all matching" includes a matching bill check with no payment to clear. The view carries `reconcileCount`, never ids. The review MCP server's `review_reconcile_status` reports `billingDate` from the record for a reconciled card.

**Alternatives considered.**

- *Clear the payments for the person, inside the commit.* Rejected: a write the person did not see and that the check did not list; the cleared route already is the person's explicit step.
- *Count the payments without clearing them.* Rejected: the commit would then lock rows while the payment stayed uncleared, which YNAB's own reconcile would not.
- *Keep the cleared-balance gate for a card.* Rejected: a card's cleared balance holds rows of later bills, so the four numbers never agree ([#163](0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md)).

**Consequences.**

- A bill commit is only as safe as the stored ids: any change to a row the bill covers is `billRowsChanged`, and the person checks the card again.
- The payments are locked with the bill, as YNAB's reconcile would, and are the only rows outside the bill's own that a commit changes.
- Nothing changes for a bank or Max account: the four-number gate of [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md) holds.
- The record's `billingDate` is the app's own date for the reconcile; YNAB's `last_reconciled_at` still cannot be set.
