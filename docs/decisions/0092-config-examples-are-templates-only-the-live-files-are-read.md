# 92. Config examples are templates; only the live files are read

- **Status:** Amended by [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md), [#122](0122-config-errors-name-the-file-the-place-and-the-fix.md), [#126](0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md)
- **Date:** 2026-11-14
- **Area:** Sync and matching
- **Amends:** [#18](0018-persist-learned-payee-renames-and-apply-them-first.md), [#20](0020-classify-rows-with-config-driven-provider-rules-always.md), [#23](0023-suggest-categories-from-an-ordered-config-driven-rule.md), [#75](0075-enforce-process-file-write-and-route-body-rules.md), [#80](0080-closed-cards-leave-the-rules-seed-id-less-card-charges-go.md)
- **Since then:** [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md) drops the "kept on purpose" exception: bank reference numbers, transaction identifiers and amounts are invented too, and the rule now covers commit messages, branch names and PR text. A missing or broken live file is now shown on the dashboard, not only on the worker's stderr, and a broken rules file ends a sync with a `config` error naming the file and the place ([#122](0122-config-errors-name-the-file-the-place-and-the-fix.md)). A rule's target account name no longer has to match the budget byte for byte: whitespace and Unicode form are normalised on both sides ([#126](0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md)).

**Context.** The owner asked to take their personal configuration out of the repository and
make it generic. `config/provider-rules.example.json` was committed, and it was also the owner's
live rule set. It named the owner and a second account holder, card last-4 digits, account names, a
brokerage and their employer. The same kind of data was spread across about 120 tracked files:
tests, docs, decision records, STATUS, design_handoff and CLAUDE.md. The three rule and alias
stores were each loaded as "committed seed merged under a gitignored live file":
- provider rules: live wins per provider;
- category rules: live wins wholesale;
- payee aliases: live wins per key.

So the seed could not become generic without changing what a sync does.

**Decision.**
- **Live files only.** `loadProviderRules`, `loadCategoryRules` and `loadAliasStore` read only
  the gitignored live file. A MISSING live file is an empty store, the same as a missing
  `config/accounts.json`. A present but broken file still fails loudly.
- **The worker says so.** It logs one line when the provider or category rules come back empty,
  because an empty set looks exactly like rules that never match. The line goes to the worker's
  stderr, which the UI does not show; a job-level notice on `/sync` is a follow-up.
- **Examples are templates.** `config/*.example.json` are generic copy-me templates with
  placeholder names. No loader reads them, and `config-schemas.test.ts` still validates them.
- **Test fixtures.** The engine suites run on `src/sync/test-support/fixtures/*.json`: the old
  rule sets, pseudonymized. The schema test validates them too.
- **Owner pill.** `owner` in `config/accounts.json` is any non-empty name, no longer the enum of
  the owner's two names. The dashboard pill gets a hue per owner, in order of first
  appearance, from a fixed palette.
- **Pseudonyms.** Every tracked file uses a fixed map:

  | Real | Pseudonym |
  |---|---|
  | owner | Alex / אלכס ישראלי / ISRAELI ALEX |
  | second account holder | Sam / סאם |
  | budget | Family |
  | cards | 7101–7109 |
  | real YNAB ids | fixed fake UUIDs `aa00000N-…` |
  | brokerage | Broker / Pension |
  | employer | Employer / מעסיק |

  Shop locations, two private payees and two sensitive category names are neutralised the same
  way. GitHub URLs stay.
- **Kept on purpose:** bank reference numbers and a few transaction amounts. They are transaction
  data, not identifiers, and they are embedded in worked import-id examples that would stop
  adding up.
- **Owner-specific rules leave CLAUDE.md.** These are the card-payment routing, closed cards,
  the employer budget and category conventions. CLAUDE.md now points at the live files; the
  concrete facts live in the owner's auto-memory, outside the repo.

**Alternatives considered.**
- *Fall back to the generic example when the live file is missing (the old merge).* Rejected
  by the owner. A provider missing from the live file would pick up the template's
  placeholder targets and fail that provider's accounts, and generic aliases would leak into
  real payees.
- *Make only the example generic and leave tests and docs as they were.* The owner chose the
  full sweep.
- *Rewrite git history.* Out of scope. The repository is private, and the old content stays in
  history, PR bodies and bot comments.

**Consequences.**
- A fresh checkout runs with no rules until the owner copies the templates. The owner's live
  files were created from the old seed before this change merged, byte for byte, plus the 12
  seed aliases merged into `config/payee-aliases.json` through `updateLiveAliasStore`, so the
  owner's effective rules are unchanged.
- **Redaction exception.** This change rewrote the bodies of earlier decision records, plans and
  STATUS entries, replacing real identifiers with the pseudonyms. That is an approved exception
  to "never rewrite an old decision's body": only names and numbers changed, never reasoning.
- No test guards against personal data coming back. CLAUDE.md states the rule; a
  hashed-token denylist test is a possible follow-up.
