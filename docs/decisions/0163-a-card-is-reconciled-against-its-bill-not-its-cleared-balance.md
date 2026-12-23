# 163. A card is reconciled against its bill, not its cleared balance

- **Status:** Amended by [#164](0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md), [#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md), [#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)
- **Date:** 2026-12-21
- **Area:** Worker and jobs
- **Amends:** [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md), [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md), [#157](0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md)
- **Since then:** The bill commit exists: a bill check commits through its own gate over the stored ids, the card payments it waits for and the reconciled sum, after those payments are marked cleared, and the record carries the bill's date ([#164](0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md)). A fresh card check that kept its bills is compared with YNAB again when it is read and reconciled, so its bill and lists are no longer as of the check ([#177](0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md)). A sync now saves a card's bills for a check too: it keeps every row of its last window, with the sync's own dates, and its review rows stay the same ([#178](0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md)).

**Context.** The balance check ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)) compares a provider's figure with YNAB's whole cleared balance. That works for a bank account. For a credit card it cannot: no card company reports "everything charged and not yet paid" the way YNAB holds it. A person reconciles a card against a statement instead: the figure is the bill the card's site shows, and when YNAB's rows up to that bill add up to it, those rows are done.

A first attempt read the card-list page of Isracard and Amex. A real run on several cards showed that its figure is credit used: the next bill, plus charges on later bills, plus the whole remainder of every instalment plan, plus authorisations not yet posted. None of the cards matched the bill on the card's site or YNAB, so the figure could not be made to match by any rule about rows. The bill itself was already in a response the scraper fetches on every sync and then drops.

**Decision.** For Isracard, Amex and Visa Cal (`BALANCE_BASIS` `bill`), a check compares the card company's bill with YNAB's rows up to that bill, exactly, in milliunits.

- **The bill.** Two small hunks of the scraper patch keep what the scraper already reads: Isracard and Amex bills per card (each with its shekel, dollar and euro parts) and the off-cycle debits; Visa Cal's own upcoming bill, from the card-level frame only, never the account total shared by several cards (no such frame is `noBalance`). The card-list page is never opened.
- **The newest matching bill.** The candidates, newest first, are the upcoming bill and the last bill already charged (Visa Cal has only the upcoming one). Each is compared with the sum of YNAB's rows up to it. The first that matches is chosen; with none, the upcoming bill's difference is shown. A bill with a foreign-currency part is skipped, never reconciled on its shekel part.
- **Rows up to a bill (the four rules).** A non-deleted `cleared` or `reconciled` YNAB row, a split parent once, is up to bill N when it is: (1) already `reconciled`, unless the strong match tiers place it on a later bill; (2) `cleared` and matched, by the strong tiers alone, to a fetched row whose billing date is on or before N's; (3) a `cleared` transfer within three days of an earlier bill's payment date (or of an off-cycle debit's own bank payment, by amount); or (4) `cleared` and dated before the fetch window and, unless it is a transfer, before the earliest fetched row too, so older than any row the fetch could place (the fetch never places a card payment, so an earlier bill's payment counts by the window alone). A pending provider row has no billing date and is never up to a bill. Any other row stays cleared, does not prevent a match and is never in the rows to lock.
- **The check.** It is schema 2. It keeps every row the bank returns (`keepAllRows`), starts on the first of the previous month, carries each row's `billingDate` (which never touches an `import_id`) and stores the bill compared, the candidates, the ids that would be reconciled, and the later-bill and payment counts. A bill check's state compares the stored bill with the rows up to it, never the live balance. A schema 1 file is read only for a bank or Max basis. The chip names the bill: "Matches the 10 Jan bill", "Off by ₪X from the 10 Jan bill".
- **State in this change.** Checks are read-only. The commit route refuses a bill check (`billCommitUnavailable`) until the bill commit, a later change, exists; the balance gate is never used for a card.

**What the measurement showed.** The real run found three mechanisms the design had to meet:

- The scraper's start-date filter drops a charged bill's purchases from earlier months, because a purchase belongs to the bill by its billing date, not its own. A bill check therefore reads from the first of the previous month and keeps all rows.
- Visa Cal dates a later instalment in its own month, so the client's end-date cut drops rows that belong to the upcoming bill. A bill check turns that cut off.
- Isracard charges some purchases straight to the bank outside the bill. They appear as marker rows the library dropped; they are now kept as off-cycle debits and paired with their own bank payment by amount within three days, so the payment is not mistaken for a bill's.

**Alternatives considered.**

- *The card-list figure.* Rejected: credit used, not a bill (above).
- *Compute each bill from the fetched rows.* Needs no patch, but proves only that YNAB has the rows the scraper returned, never that the scraper missed none, which is what an independent figure is for.
- *A separate statement-reconcile feature.* Rejected: a second page, routes and records that duplicate the commit's safeguards.
- *Lock by date.* Rejected: a row the bill does not include would be locked.

**Consequences.**

- The patch gains hunks for the bills, the Cal card bill and the off-cycle debit markers, and a check's `keepAllRows`; a scraper bump must carry them over ([#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)).
- Max stays on `creditUsed` and shows "Off by" until a source for its bill is found. A bill with a foreign-currency part is skipped. A rare case of an off-cycle debit and another transfer with equal sums can show a false "Off by", never a lock on a row.
- The commit of a bill is the next change: its gate reads the stored ids and refuses when any changed.
- Logs carry outcome codes only, never a bill, an amount or a card.
