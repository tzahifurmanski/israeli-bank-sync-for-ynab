# 150. AGENTS.md is the rule file and the reference docs describe the present

- **Status:** Active
- **Date:** 2026-11-29
- **Area:** Documentation
- **Amends:** [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)

**Context.** Before the repository is published (YNA-219), two kinds of document still read as
one maintainer's working notes rather than as documentation a stranger can use.

- **The rules lived in one tool's file.** [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
  made `CLAUDE.md` the rules a contributor's agent needs (about 29 KB) and kept `AGENTS.md` as a
  5 KB tool-neutral summary. Claude Code reads `CLAUDE.md`; Codex, Cursor and the other agents
  read `AGENTS.md`. So every agent but one got the summary, and a contributor using another tool
  was told the full rules were in a file their agent does not load.
- **The reference docs were notes.** `docs/reference/web-gui.md` held one bullet of about
  12,700 characters ("Real Sync Pipeline (Phase 6, IMPORTANT)"), `setup-and-integrations.md`
  forty-one lines over 400 characters (the longest 8,803) and 32 dates, `sync-logic.md`
  sixty-three such lines and 17 dates. They opened with "Moved verbatim from CLAUDE.md on …",
  named plan phases ("Phase 3" to "Phase 6", nine times in one file), dated each change ("since
  …", "undocumented before …") and told how bugs had been found. Several sentences were stale:
  functions that no longer exist (`writeDecisionStore`, `writeAliasStore`,
  `shouldRetryRejectedLogin`), windows and provider lists that had changed, line numbers that
  had drifted, anchors that did not resolve.
- `docs/ARCHITECTURE.md` described the app as running "on the owner's laptop, for one
  household budget", and its known-gaps table had a ticket column, though the tracker is
  private.

**Decision.**

- **`AGENTS.md` holds every rule.** Every bullet of the old `CLAUDE.md` and the old `AGENTS.md`
  is in the new `AGENTS.md`, laid out for a reader: what the project is, where things are, the
  commands and how to try the app, the rules for every change, then the rules by area (money,
  credentials and logs, privacy, banks, the scraper patch, the web app, the worker, the MCP
  servers, configuration and demo mode, code and tests, docs and CI). Each rule is still one
  line that cites its decision, and where a guard test enforces it the test is named. A long
  rule that held several rules became several lines; no rule was dropped or loosened. A
  checklist mapping each old bullet to its new line was made for review and not committed.
- **`CLAUDE.md` imports it.** It is a pointer for a reader who opens it, the line `@AGENTS.md`,
  and three notes that concern Claude Code alone (keep the import, put rules in `AGENTS.md`,
  where Claude Code reads the MCP servers from). Claude Code's documentation
  (code.claude.com/docs/en/memory, "Import additional files" and "Share one file with other
  coding tools") says a `CLAUDE.md` may import a file with `@path`, that the imported file is
  expanded into the context, and recommends exactly this for a repository that keeps its
  instructions in `AGENTS.md`. Import parsing skips code spans, so other files mention the
  import in backticks.
- **The guards follow the rules.** `src/ci/docs-defaults.test.ts` reads the per-provider item
  defaults from `AGENTS.md` (it fails with one removed). `src/ci/docs-guards.test.ts` now checks
  `AGENTS.md`'s relative links and private references as it does `CLAUDE.md`'s: a broken link
  and a claude.ai link planted in `AGENTS.md` fail it, where the previous version passed.
  `src/ci/private-references.test.ts` counts `AGENTS.md` among the files its vacuity check needs
  to scan, and `src/ci/agent-docs.test.ts` now also reads `CLAUDE.md` for a pointer to a Claude
  Code settings file. A new guard, `src/ci/agent-instructions.test.ts`, holds the import itself:
  `CLAUDE.md` has a line that is exactly `@AGENTS.md` outside code, imports nothing else and stays
  at most 20 lines (a mechanical stand-in for "holds no rules"), and `AGENTS.md` has no `@path`
  token outside code spans and fences. Each assertion fails when its line is deleted, wrapped in
  backticks or put in a fence, when a bare `@docs/x.md` is added to `AGENTS.md`, or when
  `CLAUDE.md` grows past the cap. The review workflow, which tells the reviewer to read `CLAUDE.md`, is unchanged: the
  import gives it the rules, and an edit to a workflow file would make the review skip the pull
  request.
- **The reference docs describe the system as it is.** `web-gui.md`,
  `setup-and-integrations.md` and `sync-logic.md` are rewritten as sections with short
  paragraphs, lists and tables, each with a contents list and an introduction that points at
  `AGENTS.md`. No prose line is over 400 characters (the longest is 365, a quoted error message).
  No date of a past change, no plan-phase name and no story of how a bug was found is left: where
  a sentence mixed the two, the behaviour and its reason stay in one sentence and the history is
  dropped or left to the decision it cites. Three dates remain in `setup-and-integrations.md`,
  as current facts: the OneZero certificate's expiry and a worked example of Israel-time date
  conversion. Every backticked identifier of the old files is still present unless it named
  something that no longer exists or was part of a story; no decision reference was lost. The
  headings other files cite keep their anchors (`#onezero-client-certificate`,
  `#transaction-matching`, `Credentials`, `Split transactions`, `YNAB API gotchas`).
- **Stale facts were corrected** against the code as the files were rewritten: among them the
  store writers (`updateDecisionStore`, `updateLiveAliasStore`), the needs-review predicate
  (`isTrustedSuggestion`), where the row chokepoint lives (`applyRowPatch` in `row-patch.ts`),
  the dashboard's live `waiting` count, the interactive providers (Hapoalim, Isracard, Amex), the
  per-provider window caps (Isracard three months, OneZero twelve), the bank lanes, the API route
  list, the scenario files, and the patch docs' citations of `CLAUDE.md` sections that no longer
  exist. Code comments that cited `CLAUDE.md` sections now cite `AGENTS.md` or the reference doc;
  three that were wrong about the code were corrected. No behaviour changed.
- **`docs/ARCHITECTURE.md` is written for a public reader**: a single-user app that runs locally,
  with no hosted service; "the user" for the person running it and "the maintainer" for the
  canary sync; MCP servers for any client; and no ticket column.

**Alternatives considered.**

- *Make `CLAUDE.md` a symlink to `AGENTS.md`.* Claude Code reads through it, but its Edit and
  Write tools refuse to write through a symlink, and a checkout without symlink support gets a
  one-line file holding a path.
- *Keep both files in full.* Two copies of 30 KB of rules drift; #142 already had to say "keep
  `AGENTS.md` in step", and nothing checked it.
- *Delete `CLAUDE.md` and rely on Claude Code reading `AGENTS.md` itself.* Its documentation says
  it does so only when no `CLAUDE.md` exists, from a recent version on, and not in every kind of
  session; the review workflow also reads `CLAUDE.md` by name. The import works in all of them.
- *A `CLAUDE.md` that only tells the reader in words to read `AGENTS.md`.* The documentation
  notes Claude then sees `AGENTS.md` only if it decides to open it. The pointer sentence is kept
  for a person and for a tool that reads the file without expanding imports, beside the import.
- *A guard on the reference docs' shape* (line length, dates, phase names). Not added: dates are
  legitimate in examples and current facts, and a review reads the prose anyway. The line-length
  and date counts above were measured for this change.

**Consequences.**

- A new or changed rule goes into `AGENTS.md`; `CLAUDE.md` holds only what concerns Claude Code
  alone, and keeps its `@AGENTS.md` line. An `@path` written outside backticks in `AGENTS.md`
  would itself be expanded as an import by Claude Code, so paths there stay in code spans. Both
  are guarded (`agent-instructions.test.ts`); the 20-line cap is a proxy, so a short rule added
  to `CLAUDE.md` still needs a reviewer to catch it.
- `AGENTS.md`'s size is no more machine-checked than `CLAUDE.md`'s was; a reviewer keeps it to
  one line per rule.
- The automated review sees the rules only through the import. If a future version of the
  review action stops expanding imports, the pointer sentence still sends the reviewer to
  `AGENTS.md`, and the workflow's prompt is the place to name it.
- The reference docs no longer carry the history of each rule. That history is in the decision
  records, which a sentence cites wherever the reason is not obvious.
