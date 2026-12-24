# Coming from Caspion or moneyman

If your YNAB budget already holds transactions exported by
[Caspion](https://github.com/brafdlog/caspion) or
[moneyman](https://github.com/daniel-hauser/moneyman), a first sync here matches those rows
against your budget instead of offering them as duplicates.

## What to expect on a first sync

Neither Caspion nor moneyman writes `ys:` import ids, and neither tool's `import_id` can be
rebuilt from a bank fetch here (the shapes are recorded in
[sync-logic.md](reference/sync-logic.md#import-ids-from-other-tools)). Instead, the matcher
pairs existing YNAB rows with fetched bank rows by **date (±1 day) and exact amount**.

Our scenario tests verify that:

- **Caspion-shaped rows** — both newer rows with Caspion's 36-character `import_id` and
  pre-December 2024 rows with no `import_id` — match by date and amount and are **not** offered
  as new.
- **moneyman-shaped rows** — both 32-character hex ids and pre-late-September 2026 decimal
  ids, and both `cleared` rows and rows sent with no `cleared` value (`uncleared`) — match by
  date and amount and are **not** offered as new. Because moneyman's `uncleared` rows still
  carry an `import_id`, they match and stay `uncleared` in YNAB rather than receiving a pending
  update. Once the bank has posted them, they can make the balance check show a difference until
  you mark them cleared (in YNAB or from the reconcile page).

## Cases that do not match

Because matching against another tool's rows relies on date (±1 day) and exact amount alone,
three cases do not match automatically:

- **Date more than a day apart.** If the row in YNAB is 2 or more days away from the bank row's
  date, it does not match. The review screen offers the bank row as **new**; ignore it if the
  transaction is already in your budget.
- **Charge that posted with a different amount.** If the posted amount differs from the row in
  YNAB (for example, a foreign-currency charge that settled at a different amount), it does not
  match. The review screen offers the bank row as **new**.
- **Two rows of the same amount, on the same day or a day apart.**
  - When **both** rows are already in YNAB, both match and neither is offered as new.
  - When **only one** row is in YNAB, the matcher does not compare payee names on
    date-and-amount matches: the first bank row in the fetch claims the single YNAB row, and the
    second bank row is offered as **new** (even if the YNAB row's payee matched the second bank
    row, and even when the two bank rows are on adjacent days such as the 17th and 18th). Compare
    payees before approving: the offered row may already be in YNAB while the other charge is the
    missing one. If so, ignore the offered row, enter the missing charge by hand, and **mark the
    hand-entered row cleared** in YNAB. Leaving it `uncleared` keeps it out of YNAB's cleared
    balance (so the balance check shows a difference) and causes the next sync to match the
    ignored bank row to it as a pending update carrying the other merchant's bank data (because
    new-row ignores and pending-side ignores are recorded separately).

## Start with a short first lookback

Choose a short lookback (for example 1 month, overlapping only your recent transactions) rather
than fetching a full year on your first sync. Older months you already reconciled in YNAB do
not need to be fetched again, and a shorter lookback keeps the review small if any of the
unmatched cases above appear (and avoids unnecessary sign-ins on rate-limited providers such as
Isracard and Amex).

## Check with the balance check

After you finish reviewing (import or ignore any remaining rows so no review session is
waiting), run **Check balances** on the dashboard (or open an account's reconcile page) to
compare YNAB's cleared balance — or, for Isracard, Amex and Visa Cal, the card's bill — against
what the bank or card company reports. Note two limits:

- A duplicate of one charge can stand in for a missing charge of the same amount, so the balance
  check does not show it. In the swapped same-amount case above, approving the offered duplicate
  gives YNAB two rows of that amount that add up to the bank's balance, so the balance check still
  reports a match.
- Matched moneyman `uncleared` rows stay `uncleared` in YNAB and are left out of YNAB's cleared
  balance, so they show as a difference until you mark them cleared in YNAB or from the reconcile
  page.

## When to stop the other tool

Stop every scheduled or manual run of the other tool **before** you import your first review
session here (ideally right after your last run of the old tool, before you switch). If both
tools write to the same YNAB budget, a row written by the other tool between your sync and your
import — or after you begin importing here — can leave you with two copies (one with the other
tool's `import_id` and one with `ys:...`) or extra unmatched rows to clean up.
