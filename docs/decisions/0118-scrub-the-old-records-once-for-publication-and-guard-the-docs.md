# 118. Scrub the old records once for publication, and guard the docs

- **Status:** Amended by [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
- **Date:** 2026-11-27
- **Area:** Documentation
- **Amends:** [#67](0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md), [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md)
- **Since then:** `PR #n`, `YNA-n` and commit hashes now stay only in the decision records and their index; everywhere else they were removed, and `src/ci/private-references.test.ts` refuses them ([#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)).

**Context.** The private repository is to be published as a new public repository, seeded with
one commit of the current tree (YNA-184). The decision records and `docs/LESSONS.md` stay: they
are the project's best account of why it is built the way it is. But they were written for the
owner and for the AI agents working with the owner. #92 and #107 had replaced the real values
(names, card numbers, ids, amounts). A full read of every decision record, the lessons, the
architecture, reference, patch and performance docs and the root documents still found:
- the name of another of the maintainer's repositories, in two records and in the status log;
- clock times, to the minute or second, of real sync runs, CI runs and merges;
- GitHub Actions run ids, a sync job id and a probe-run tag that encodes the second a run
  started;
- home-directory paths naming where the live checkout and a backup are kept, and a VPN brand;
- narrative beyond the mechanism: a family member's role, what a payment was for, which person
  holds which card, health-related and household payees, local shops and a gym;
- the owner's merchant-to-category conventions, copied into a reference document although
  #92 had moved them to the gitignored live file;
- a claude.ai product link in two instruction-file headers.

Two things would also confuse a stranger. `PR #n`, `#n` and `YNA-n` point at pull requests and
an issue tracker the public repository does not have. And 35 decision files had names that stop
mid-phrase (`…-android-tls-fingerprint-and.md`, `…-stdin-heredoc-do-not.md`, a cut inside
`sign-in`) or that no longer match a retitled heading. The log's split (#67) cut names at a
length limit, later names copied the pattern, and the docs guard checked only that a name was
lower-case words after the number.

**Decision.**
- **Old bodies edited once, for privacy.** For this publication only, the body of an old record
  was edited to remove private material, by the smallest change that keeps its reasoning. No
  reasoning, status or relation changed. The one header line touched is 0051's
  `Original title`, which named the other repository. This is the same exception #92 and #107
  took. The categories, across 20 decision records and 9 other documents:
  - another repository's name → "another of the maintainer's repositories";
  - minute-level times → the date, or relative wording that keeps the order and the gaps the
    argument uses ("three minutes later", "run 3");
  - run, job and probe ids, timing-report file names → removed or made generic;
  - home paths, a backup path, a VPN brand → generic words;
  - household narrative → the mechanism only ("a monthly standing order", "a second account
    holder", "no Amex account is configured");
  - the copied category conventions → a pointer to `config/category-rules.json`.
- **What stays.** `PR #n`, `#n`, `YNA-n` and short commit hashes, because they tie a decision to
  the change that made it. Dates, durations and measurements. Illustrative times in technical
  explanations (a DST switch, a UTC offset). #92's pseudonyms and #107's invented values.
  Nationwide brands. "The owner", which reads as whoever runs the app.
- **Amends #107.** CI run ids and URLs of this repository's runs and pull requests no longer
  "stay": they are not personal, but they point at private history and trace when the owner
  worked. Narrative about the household beyond the mechanism goes too, even in generic words.
- **The references are explained once.** `docs/README.md`, the preamble of `docs/DECISIONS.md`
  and a new header in `docs/LESSONS.md` say that those references point at the project's private
  development history and why they are kept. `docs/README.md` also says what "the owner" means.
- **Amends #67: a file is named after its title.** The name after `NNNN-` is the whole title in
  lower-case words joined by hyphens, an apostrophe as a hyphen. The guard accepts a shortened
  name only if it is the title's first whole words (a hyphenated word such as `sign-in` is one
  word; an apostrophe may also be dropped, as the older names do) and it does not end on a
  closed-class word: an article or determiner, a conjunction, a negation, an auxiliary or a
  preposition. The 35 files that broke the rule now carry their whole title, and every link to
  them moved with them.
- **A guard for private references.** `src/ci/docs-guards.test.ts` fails on any Markdown file
  under `docs/`, and on `README.md`, `CLAUDE.md`, `CONTRIBUTING.md` and `SECURITY.md`, that holds
  a link to claude.ai or linear.app, a full link to a pull request or an Actions run of
  any repository other than the upstream scraper (`eshaham/israeli-bank-scrapers`), or a
  `/Users/<name>` or `/home/<name>` path. A second test pins each pattern, so loosening one fails
  even while the docs are clean.

**Alternatives considered.**
- *Rename every file to its full title.* About 80 renames, most of them names that already read
  as a clean phrase. The defect was the dangling cut, not the length.
- *Cut each bad name back to its last content word.* It shortens names that were already short
  and needs a cut point nobody chose. The whole title is the template's own rule.
- *A fixed length cap.* A cap is what cut the names mid-phrase in the first place.
- *Replace "the owner" throughout.* It reads correctly as the person running the app; only
  sentences about the author's own life changed, and those fell under the privacy edit.
- *Keep CI run ids, as #107 did.* A link to a private run does not resolve for a reader of the
  public repository, and the ids and times together trace the owner's schedule.
- *Delete the records with the most incident detail.* Rejected: the incidents are what make the
  rules credible, and the mechanism survives the edit.

**Consequences.**
- A branch that links a renamed file must take the new name; the docs guard's link test names
  every broken link.
- A new decision file is named after its whole title (`docs/decisions/TEMPLATE.md`).
- The private-reference guard reads Markdown only. Code comments, tests and fixtures are not
  covered, and some household words, a neighbourhood in a location-suffix example and co-brand
  card labels remain there; replacing them consistently across code and tests is a follow-up.
- The guard cannot judge narrative or a real-looking value. That stays a review job, as #107
  says.
- The old dated `docs/STATUS.md` was not read for narrative here: [#116](0116-status-becomes-a-current-state-page-the-dated-log-leaves-the-tree.md)
  replaced it with a short current-state page, which was swept with the same rules, as were
  decisions #116 and #117.
