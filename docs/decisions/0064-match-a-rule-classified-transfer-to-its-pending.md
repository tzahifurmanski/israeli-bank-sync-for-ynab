# 64. Match a rule-classified transfer to its pending placeholder, ignoring the amount

- **Status:** Active
- **Date:** 2026-09-01
- **Area:** Sync and matching
- **Amends:** [#4](0004-match-transactions-by-import-id-then-date-and-exact.md), [#20](0020-classify-rows-with-config-driven-provider-rules-always.md)
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 48 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** The owner keeps scheduled transfers in YNAB as placeholders for each month's card payment, each with an estimated amount and a `Transfer : …` payee. No match tier could see them. The real bank debit arrived as a new row, and importing it would have doubled the placeholder.

At the same time, six transfer targets in the provider rules were found to be silently dead. The YNAB accounts had been renamed, the exact-name lookup missed, and each row quietly became a regular one, with only a line on the worker's error stream that nobody saw.

**Decision.** Three parts, shipped together in pull request 48:
1. Provider rules classify rows before matching, over the whole fetched set. Their results are passed into the matcher, keyed by the row object.
2. A new tier: a bank row that a rule calls a transfer claims a pending YNAB transfer to the same target account, in the same direction, within 3 days. The amount is deliberately not compared.
3. Every transfer target named in the rules is checked against the budget's open accounts before any account syncs. A missing target fails the run and names the provider, the rule group and the target.

Pull request 81 added one case: a placeholder with a zero amount matches either direction, because every one of the live placeholders turned out to be zero.

**Alternatives considered.** Leaving out the amount check was the owner's choice: "the estimate can be arbitrarily off". Failing the sync on a renamed account, and not degrading quietly, was also the owner's explicit choice.

**Consequences.**
- Importing the matched placeholder writes the bank's date and amount over the estimate.
- The ledger guard applies, and a cleared placeholder is never claimed.
- A rename in YNAB blocks syncs until the rules file is fixed. [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md) later narrowed that to the accounts of the affected provider.
- Target names must match YNAB exactly, spacing and suffix included.
- The label a transfer row shows comes from one producer, `transferPayeeLabel` ([#29](0029-guard-transfer-payee-labels-at-six-points-not-one-filter.md)).

**Sources.** `docs/STATUS.md`, entries "Dress-rehearsal fixes: category chip state + transfer-placeholder matching" (2026-09-01) and "Dress-rehearsal round 2" (2026-09-02); `src/sync/matcher.ts`; `src/sync/provider-rules.ts`; commits `23e50f4` and `b8c87d2`.
