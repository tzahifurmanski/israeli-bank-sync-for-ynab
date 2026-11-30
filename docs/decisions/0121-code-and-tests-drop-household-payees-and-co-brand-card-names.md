# 121. Code and tests drop household payees and co-brand card names

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** CI and process
- **Amends:** [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md)

**Context.** The repository is being prepared for publication. [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md)
replaced the real values in the tracked tree with invented ones, and
[#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) scrubbed the
Markdown docs. #118's private-reference guard reads Markdown only, and its own consequences named
what was still left in code comments, tests and fixtures: household words, one neighbourhood in a
location-suffix example, and co-brand card labels. A review of that pass (YNA-200) found them in
about forty files:
- payee words and memo purposes that described one household's own payments rather than a
  generic merchant, in fixtures, scenario tests, e2e seeds and code comments;
- one neighbourhood, and to a lesser degree one city, repeated across every location-suffix
  example, including the one in `CLAUDE.md`, decision #9 and `docs/reference/sync-logic.md`;
- account names built from a co-brand label and a card number, which tell a reader which card
  products the household holds;
- "real case" and "Live <date>" comments that framed an example as the owner's own event, and a
  55-category budget snapshot whose names still described the household.

**Decision.**
- **What counts, extended.** #107's rule now names these too: a payee word or purpose that
  describes a household's payments, a locality that repeats across examples, a card's co-brand
  label used as an account name, a budget category name that describes the household, and a
  family role used as an example name.
- **Payee words become generic, invented ones.** A recurring standing order is `ביטוח רכב`, two
  loan deductions are `החזר הלוואה` and `הלוואה מסלול ג`, two same-day payments to one payee go to
  `המוסך` with the memo `תשלום רבעון א׳`, a split payee and its alias are `חברת ביטוח לדוגמה` and
  `פוליסת ביטוח`, a subscription is `שירות סטרימינג`, a payee with a number is
  `מסגריית הגליל 18`, a brokerage descriptor uses the Broker pseudonym, and a rule-named payee is
  `השרברב`. Hebrew stays Hebrew, with the same punctuation quirks (a geresh, a truncated last
  word, a number inside the memo), so normalisation, RTL and memo extraction take the same paths.
- **Locations are spread.** The location-suffix examples use several unrelated large cities
  (`פוקס באר שבע`, `רולדין ירושלים`, `בי דראגסטורס אשדוד`, `סופרפארם חיפה מרכז`). The chain name
  and the suffix that is stripped to match an existing payee stay.
- **Card accounts are named after their issuer.** Every account keeps the format the rules match
  byte-exactly, `<Label> - <last4> (<suffix>)`, with both suffix styles still in use:

  | Card | Account name | Note |
  |---|---|---|
  | 7101 | `Max - 7101 (A)` | closed |
  | 7102 | `VISA - 7102 (A)` | closed |
  | 7103 | `VISA - 7103 (A)` | |
  | 7104 | `Cal - 7104 (A)` | the Employer-budget card |
  | 7105 | `Isracard - 7105 (A)` | |
  | 7106 | `Isracard - 7106 (A)` | |
  | 7107 | `Isracard - 7107 (OZ)` | |
  | 7108 | `Isracard - 7108 (OZ)` | |
  | 7109 | `Isracard - 7109 (A)` | |

  The short forms follow (`Cal-7104`, `Isracard-7107`), and so do derived test ids.
- **Comments describe the mechanism.** "Live <date>" and "real case" framings became the
  mechanism ("two payments to one payee, one reference, one day"). Dates of fixes, measurements
  and library error texts stay, as #118 allows.
- **The invented people are listed.** `docs/reference/setup-and-integrations.md` now names every
  invented person the fixtures use, beside Alex and Sam.
- **Example item names use the pseudonyms.** The example 1Password item name in the MCP tool's
  `itemName` description, the `config/accounts.schema.json` description, `config/accounts.example.json`
  and the MCP tests named a family role. It is now `Isracard-Sam`, as the README already writes it.
- **No runtime logic change.** Fixtures, tests, e2e seeds and the two example configs changed
  values. Source files changed in comments only (`matcher.ts`, `provider-rules.ts`,
  `sync-decisions.ts`, `sync-cli-core.ts`), apart from that one example inside the MCP tool's
  description text. No default, rule or schema structure changed, and every test asserts what it
  asserted before.
- **Old records edited for privacy only.** Decisions #9, #40, #80 (its title as well, which
  carried a card label), #96 and #106, the index, `docs/LESSONS.md`, a performance note and a
  patch note had a specific value swapped for its new one. This is the same exception #92, #107
  and #118 took.
- **What stays.** Bank and card-company names, which are the supported providers; nationwide
  chains as merchants; the OneZero subscription label the skip rules key on; the invented people
  #107 introduced.

**Alternatives considered.**
- *Keep the co-brand labels as product names, not identifiers.* Rejected: together with a card
  number they say which co-branded products one household holds.
- *Neutral labels such as `Card A - 7104`.* Rejected: an issuer name reads like a real budget,
  keeps the examples useful to a stranger configuring rules, and reveals nothing the supported
  providers do not.
- *A guard test over code and tests.* Not done, for #107's reason: a denylist test needs the real
  values in the repository. The opt-in local guard (#113) covers commits on the owner's machine.

**Consequences.**
- A new example names a card after its issuer and spreads locations; a new fixture invents its
  payees from generic words.
- The docs guard still reads Markdown only. Code, tests and fixtures stay a review job.
- An example item name, like any example value, uses the pseudonyms (`Isracard-Sam`,
  `Visa-Alex`), never a family role.
