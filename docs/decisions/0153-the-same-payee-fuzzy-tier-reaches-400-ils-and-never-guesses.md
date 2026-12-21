# 153. The same-payee fuzzy tier reaches 400 ILS and never guesses

- **Status:** Active
- **Date:** 2026-12-15
- **Area:** Sync and matching

**Context.** A monthly payment that the owner had scheduled in YNAB came back as a new row instead
of an update of its scheduled occurrence. Bank row and YNAB row had the same payee and the same
date, but the schedule still carried an amount a few hundred shekels above what the bank now
charges (a loan instalment that changed after the schedule was set). Every tier that can claim a
pending row without an import id compared the amount exactly, except priority 5
(`pendingFuzzyPayeeTier`), whose tolerance was ±5 ILS. Importing the row as new would have left
two rows for one payment, and YNAB does not merge an import into a manual row of a different
amount.

**Decision.** Priority 5 keeps its place and its other conditions (a pending YNAB row, the same
payee by `payeeNamesMatch`, ±3 days) and widens the amount tolerance to
`FUZZY_PAYEE_AMOUNT_TOLERANCE`, 400 ILS (`match-criteria.ts`), in the same direction only: the bank
row and the YNAB row must share a sign, except a ₪0 YNAB row, an estimate either sign may claim
(`transferPlaceholderTier`'s rule). At 5 ILS a refund could reach the charge it reverses only for
amounts under 5 ILS; at 400 ILS it could for ordinary ones, and the claim would turn the charge
into an inflow and import the real charge as new later. Because a wide tolerance makes two
candidates likely, the tier now claims only when exactly one free pending YNAB row is in this bank
row's reach and no other pass-2 bank row reaches that YNAB row; otherwise every row involved falls
through and is offered as new. This is the rule `scheduleMergedTier` and the restatement tier
already follow, and the reservation of exact ids follows in spirit (DECISIONS #70): a weaker claim
never takes a row that another fetched row could own.

**Alternatives considered.** A ±400 ILS tolerance on the date+amount tiers (priorities 2 and 3),
which do not check the payee: any two rows a day apart and within 400 ILS would pair, a cleared
claim would hide a real charge from import, and a pending claim would rewrite an unrelated row.
Rejected. Keeping `find` (first candidate in YNAB order): at 5 ILS a second candidate was rare, at
400 ILS two charges from one merchant within three days are common, and fetch order would decide
which one takes the row. Choosing the closest amount: a guess, and the claim rewrites the YNAB row.

**Consequences.** A claim at this tier is a pending update, so it rewrites the YNAB row to the
bank's date and amount (DECISIONS #44); with 400 ILS of reach that change can be larger than
before, and the review's "was" markers are what show it. The uniqueness check is conservative: it
counts pass-2 rows an earlier tier has already placed, so a same-payee row nearby can send a row
to review that a looser rule would have matched; that costs a row in review, never a wrong
pairing. Two same-payee pending rows within ±5 ILS of each other, which used to resolve to the
first, now go to review. Widening further, or narrowing, changes one constant and the boundary
tests in `matcher.test.ts`.
