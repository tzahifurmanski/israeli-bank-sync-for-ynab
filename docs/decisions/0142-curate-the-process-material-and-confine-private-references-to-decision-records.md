# 142. Curate the process material and confine private references to decision records

- **Status:** Amended by [#143](0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md), [#150](0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md)
- **Date:** 2026-11-29
- **Area:** Documentation
- **Amends:** [#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md), [#112](0112-make-the-workflows-fit-for-a-public-repository.md), [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md)
- **Since then:** `.claude/settings.example.json`, kept here for its MCP servers, was deleted: Claude Code does not read servers from a settings file, and the file only repeated `.mcp.json.example` with absolute paths ([#143](0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md)). `AGENTS.md` is no longer a summary: it holds every rule, and `CLAUDE.md` imports it; the reference docs it pointed at were rewritten to describe the present ([#150](0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md)).

**Context.** The repository is to be published as a new public repository, seeded with one
squashed commit of the current tree (YNA-208). The project is built with AI coding agents under
the maintainer's approval, and much of its process material was written for that pair, not for a
stranger:

- `CLAUDE.md` was 61 KB. The rules the guard tests enforce, and those that protect money,
  credentials, privacy and the banks' limits, sat beside one person's live checkout and ports,
  canaries only the maintainer can run, "update memory after every task", tracker conventions
  and the review bot's operational detail.
- `docs/LESSONS.md` was a 77 KB incident log with ticket ids, pull request labels, diary dates,
  model names and notes on agent session limits.
- Announcement drafts, a rename checklist, the repository-settings list, two upstream proposal
  drafts and the configs of two personal tools were in the tree; [#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md)
  had kept the configs "until publication".
- Code comments and test titles named private tickets and old audit labels, and the reference,
  patch and design docs cited private pull requests and tickets throughout, which
  [#118](0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) had kept
  everywhere. None of them resolves in the public repository.
- In a repository without the review token (a fork running its own pull requests), the review
  job failed instead of saying that no review ran.

The maintainer chose to curate: the public tree should read as engineering records, while being
open that it is built with AI agents under human approval.

**Decision.**

- **What left the tree.** `docs/launch/**`, `docs/reference/public-repository-settings.md`,
  `docs/patches/upstream-discussion.md`, `docs/patches/upstream-pr-description.md`,
  `.claude/ship-it.config.json` and `.claude/dependabot-triage.config.json`. They stay in the
  private history (`df3807fa`). `.claude/settings.example.json` keeps its MCP servers and loses
  the plugin enable and one person's attribution preference. The guards that read the removed
  files lost only those parts.
- **`CLAUDE.md` is the rules a contributor's agent needs** (about 27 KB): every rule a guard
  enforces, the money, credential, privacy and bank rules, and the commands, in plain one-line
  rules that cite their decision. What is still true and useful but too detailed moved to the
  reference docs: `docs/reference/dev-process.md` is rewritten around commands, tests, CI, the
  merge gate and the automated review, and three reference docs gain a short "Notes behind the
  one-line rules" section. `AGENTS.md` stays the tool-neutral summary and agrees with it.
- **`docs/LESSONS.md` keeps twenty lessons** with the most value to a stranger (locking and
  check-then-act, matching order, reader and writer fallbacks, test design, fixtures from real
  producer output, process lifecycles, build caches, gate auditing, merges, and one on working
  with coding agents), each as the rule and the mechanism, with no ids, dates or operations notes.
  It no longer needs the old-name allow-list entry, which goes.
- **`docs/process.md`** says in one page who does what (agents write most changes; the maintainer
  scopes the work and approves every merge; a person approves every imported row), how a change is
  checked, how decisions are recorded and what is private. The README and the documentation map
  link it.
- **Private references live only in the decision records.** `docs/decisions/` and
  `docs/DECISIONS.md` keep their `PR #n`, `YNA-n` and commit hashes, and the index says in one
  sentence where they point. Everywhere else they are removed: ticket ids and audit labels from
  code comments and test titles, and ticket ids, this repository's pull request numbers, internal
  change labels and audit labels from the documentation and the workflows, each sentence reworded
  to stand alone or cite the decision. Upstream pull requests stay. This amends #118's "What
  stays", which now applies inside the decision records only.
- **A guard holds it.** `src/ci/private-references.test.ts` reads every tracked text file except
  the decision records and their index, and refuses a ticket id; a pull request citation whose
  numbers are not all in an explicit list of the upstream scraper's public pull requests; an
  internal change label (`PR` and a hyphen and a capital, or a space and a number); and, in
  Markdown and YAML, a short commit hash not in an explicit list of upstream commits. Each list
  entry must stand beside an upstream mention in the tree. The lists replaced a first draft that
  excused any line naming upstream or the scraper, which a line naming the patch file would have
  used to hide any number. A bare `#n` is not refused. Planting one of each kind in
  `docs/STATUS.md`, which the old guard did not read, turned it red with four findings. The guard
  is not exhaustive: it knows the tracker's prefix, the pull request forms, the change labels and
  short hashes, and the old audit labels (`H5c`, `M22` and the like) have no pattern.
- **The review job ends green when its token is missing.** Its first step records whether
  `CLAUDE_CODE_OAUTH_TOKEN` is set (`secrets.X != ''` through `env`, since a job-level `if:` cannot
  read `secrets`; the value never reaches the shell), writes a notice when it is not, and every
  later step is gated on its output. The fork rule, timeout, permissions, pins and tool lists are
  unchanged. `src/ci/workflow-guards.test.ts` pins the step and the gates (point 11). This amends
  [#112](0112-make-the-workflows-fit-for-a-public-repository.md).
- **The marketplace stays unpinned.** Rechecked at the pinned action (v1.0.290): its
  `install-plugins.ts` accepts a marketplace only as a URL matching `MARKETPLACE_URL_REGEX`, which
  must end in `.git`, or as a local path, and the action has no ref input. A pin is therefore not
  possible through the input, and is not faked.
- **Stale text.** `docs/STATUS.md`'s plan names what is next, not the agent review interface that
  had shipped. The README's test figures say what stays true. Two prose TODOs in the review
  screens became plain descriptions. The unused dark theme went: nothing ever set the `dark`
  class, and `next-themes` was read only by the toaster, which without a provider followed the
  operating system, so toasts turned dark on a dark-mode computer. The block and the dependency
  are gone, the toaster uses the light theme, and `src/sync/theme-parity.test.ts` now asserts
  there is no dark block. The vendored shadcn components still carry `dark:` utilities, which
  Tailwind v4 ties to `prefers-color-scheme` by default, so they tinted controls in OS dark mode.
  `globals.css` now declares `@custom-variant dark (&:where(.dark, .dark *))`, which makes them
  inert, and the same test pins it (the built CSS went from one `prefers-color-scheme: dark`
  block holding fifteen utilities to none).

**Alternatives considered.**

- *Keep `CLAUDE.md` and add a preface for contributors.* The guarded rules would stay buried
  among one person's workflow, and an agent reads the whole file either way.
- *Move the full lessons log to an archive in the tree.* Rejected for the reason
  [#116](0116-status-becomes-a-current-state-page-the-dated-log-leaves-the-tree.md) gave for the
  status log: an archive in a public tree publishes what the curated page leaves out.
- *Keep the citations everywhere, as #118 did.* They do not resolve for a reader of the public
  repository. The decision records are where the link to the change belongs.
- *Also refuse a bare `#n`.* It is how a list of decisions continues (`DECISIONS #76, #122`);
  the tree has dozens of such uses in code alone, and telling them from a pull request would
  need a context rule more fragile than the references it catches.
- *Pin the marketplace by cloning it at a commit in a `run:` step* and passing the local path,
  which the action accepts. It adds a step that fetches vendor code, and it cannot be proven
  before merge, because the action refuses to run on a pull request that edits its own workflow.
  Not done.
- *Skip the review job when the token is missing with a job-level `if:`.* Not possible: GitHub
  does not offer `secrets` in a job-level `if:`.

**Consequences.**

- A new document, comment, workflow or test that cites one of this repository's pull requests,
  a ticket or an internal label fails CI, as does a short commit hash in documentation; cite the
  decision. After publication this holds for the public repository's pull requests too.
- The guard's known gaps: code may carry a short hash, old audit labels and a bare `#n` are not
  caught, and it cannot tell narrative from mechanism; that stays a review job. A new upstream
  citation needs its number or commit added to the guard's list.
- `CLAUDE.md`'s size is still not machine-checked ([#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md)); a reviewer keeps it short and keeps `AGENTS.md` in step.
- In a repository without the token, the review check is green with a notice, so it still says
  nothing on its own: read the review by its comment.
- Recheck the marketplace pin whenever the action is bumped.
