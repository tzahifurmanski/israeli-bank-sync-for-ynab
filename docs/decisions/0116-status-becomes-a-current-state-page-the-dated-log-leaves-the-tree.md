# 116. STATUS becomes a current-state page; the dated log leaves the tree

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** Documentation

**Context.** The repository is being prepared for publication as a new public repository,
seeded with one commit of the current tree (YNA-132, re-scoped). `docs/STATUS.md` had grown
into a 1,669-line, 458 KB dated log of everything that shipped, written for the maintainer:
incident write-ups from the maintainer's own syncs, the times of those syncs, "pull and
rebuild" to-dos, references to private pull requests and tickets, and the name of another
private repository. It served as the changelog. A stranger needs something else: what works
today, what is known not to work, and what is planned.

Its "Known Issues" list had also gone stale. It said the MCP servers cache their credentials
at start-up: the israeli-banks server reads each credential on every fetch
(`mcp-servers/israeli-banks/src/scraper-client.ts`), and only the YNAB server keeps its token,
from its first call. It said a re-import of a deleted transaction fails silently: the import
route now marks such a row skipped (`web/src/app/api/sessions/[id]/import/route.ts`), though the
row still cannot be imported again. A follow-up about `pickAccount` silently falling back to
the first card had been fixed by [#33](0033-the-worker-never-guesses-the-card-one-accounts-failure.md),
and several unchecked boxes still said lint is not gated in CI, which it is
(`.github/workflows/ci.yml`).

**Decision.**
- `docs/STATUS.md` is a short current-state page with three sections: **What works**,
  **Known issues and limits** and **Planned**, then one line pointing at the changelog. Every
  claim on it was checked against the code or a decision record when it was written, and it
  carries no dates of anyone's runs, no to-dos, no pull request numbers and no ticket ids.
- The dated log is **removed** from the tree, not moved to an archive in it. It stays in the
  private repository's history. This departs on purpose from the ticket's first acceptance
  test ("nothing deleted, only moved"), which was written before the destination became a
  public repository: an archive in the tree would publish exactly what the new page leaves
  out.
- STATUS.md is updated when what works, a known issue or the plan changes, not with a dated
  entry per task. A user-visible change gets an entry in `CHANGELOG.md` once that file exists;
  until the first public release there is none.
- `src/ci/docs-guards.test.ts` holds the page's shape: the three section headings, under 400
  lines, no heading that carries a date, and no checkbox line naming the owner.
- Older decision records cite STATUS entries by title and date in their bodies. Those bodies
  are not rewritten ([#67](0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md)).
  `docs/DECISIONS.md` says where those entries now live. Live documents and code comments that
  pointed into the log now point at the reference docs or a decision record instead.

**Alternatives considered.**
- *Move the log to `docs/history/` and link it.* This was the ticket's original plan. It was
  rejected because the destination is public: the log is the maintainer's incident diary, and
  sweeping it for personal data entry by entry would cost more than it is worth to a stranger.
- *Keep the log and add a current-state section on top.* Rejected: the page would still be
  1,600 lines, and the stale "Known Issues" list would still be at the bottom of it.
- *Start `CHANGELOG.md` now, seeded from the log.* Left to a separate change, so that the
  changelog starts with the first public release.

**Consequences.**
- A reader of an old decision who follows a "STATUS entry" citation finds the current page,
  not the entry. The citation still says what the source was, and the private history holds it.
- The guard cannot tell whether the page is true. A change that fixes a listed issue, or adds
  one, must edit the page by hand, and a reviewer checks it.
- Merge conflicts on the top entry of the log, a regular cost of parallel work, are gone.
  [#111](0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md) removed other
  internal material from the tree for the same reason.
