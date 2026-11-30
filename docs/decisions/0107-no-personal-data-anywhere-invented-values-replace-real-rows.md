# 107. No personal data anywhere; invented values replace real rows

- **Status:** Amended by [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md), [#121](0121-code-and-tests-drop-household-payees-and-co-brand-card-names.md), [#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md)
- **Date:** 2026-11-27
- **Area:** CI and process
- **Amends:** [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
- **Since then:** [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) drops "CI run ids stay": run ids, links to this repository's runs and pull requests, minute-level run times and household narrative beyond the mechanism are left out of the published docs too. [#121](0121-code-and-tests-drop-household-payees-and-co-brand-card-names.md) extends what counts to household payee words, a locality repeated across examples and a card's co-brand label used as an account name, replaces them in code, tests and fixtures, and names each card account after its issuer. [#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md) makes one exception: the copyright holder's own chosen name (as copyright holder, manifest `author` and the maintainer in the contribution grant) and the public repository's address; nothing else about the owner, and never in a test or a commit message.

**Context.** The repository is being prepared for publication (YNA-177, YNA-179). Decision #92
replaced the owner's names, cards, account names, YNAB ids, employer and brokerage with
pseudonyms. It kept bank reference numbers and some transaction amounts on purpose, because
they sat inside worked import-id examples, and its sweep missed some items. A second sweep of
the tracked tree found these classes still present:
- private individuals named in memo-payee fixtures, with what each payment was for;
- a building-committee payee with a street and house number;
- a spelling variant of a private name, and the owner's surname written reversed, as a bank
  memo shows right-to-left text;
- a real YNAB transaction id and real 8-character YNAB id prefixes;
- real bank reference numbers and card-company transaction identifiers;
- real merchant-and-amount pairs: recurring charges and deposits, card payments, and a
  phone-bill split with its lines;
- local businesses from the owner's rule set (restaurants, bakeries, a gym, a market stall),
  store and parking locations tied to payees, and a city code inside a card descriptor;
- the owner's budget category names for subscriptions and a property's purchase year;
- a provident-fund name and a brokerage name;
- Claude session links and a session id in old plans, and a Linear project id in a spec.

**Decision.**
- **The rule.** No personal data of any kind goes into code, tests, docs, commit messages,
  branch names or PR text. That covers names, card or account numbers, ids, real
  merchant-and-amount pairs, the employer and places. Only #92's pseudonyms (Alex/Sam, cards
  7101–7109, `aa00000N-…` ids) and invented values are used.
- **Invented values look invented.** Identifiers are zero-padded (`30000000950`, `40000404`),
  and YNAB ids are zero UUIDs with a two-letter prefix (`cc000001-0000-4000-8000-000000000001`).
  Hebrew fixtures stay Hebrew, with similar lengths and the same character classes, so the
  normalisation, RTL, location-suffix and fuzzy-matching tests still take the same paths.
- **Incident write-ups describe the mechanism, never the real row.** "Two rows share one
  reference and differ only in amount" is the finding; the reference and the amounts in it are
  invented.
- **Replacement is consistent.** A replaced value changed in every file it appeared in. Values
  derived from it were recomputed: milliunits, split lines that must sum to a total, a split's
  remainder, the fuzzy amount next to an exact one, and the truncated tail of an import id. Each
  test asserts what it asserted before.
- **What stays.** Nationwide brands stay as merchant names, with invented amounts. Generic payee
  words that name no one stay. GitHub URLs and CI run ids stay; they are not
  personal.
- **Old records edited for privacy only.** The bodies of decisions #25, #40, #43, #44, #48, #91
  and #104 had a specific value swapped for its invented one, as did STATUS, the reference docs
  and the old plans and specs. No reasoning changed. This is the same exception #92 took.
- **Out of scope here.** `design_handoff_ynab_sync/` (a later ticket deletes it), `patches/`
  (upstream code) and git history.

**Alternatives considered.**
- *Keep the real amounts inside worked examples (#92's choice).* Rejected: an amount with its
  date and merchant identifies a real transaction. The examples add up just as well once the
  derived values are recomputed.
- *A guard test over a hashed denylist of the real values.* Not done here. It would need the
  real values, hashed, in the repo, and it catches only the values someone already found. It
  stays a possible follow-up.
- *Rewrite git history.* Out of scope, as in #92; publication decides it separately.

**Consequences.**
- A new test or doc built from a live incident reproduces its shape with invented values.
- A review checks commit messages, branch names and PR text as well as files.
- A sweep looks for transformed copies of a value too: reversed text, abbreviations, spelling
  variants and derived numbers (docs/LESSONS.md).
