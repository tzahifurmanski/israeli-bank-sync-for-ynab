# 112. Make the workflows fit for a public repository

- **Status:** Amended by [#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)
- **Date:** 2026-11-27
- **Area:** CI and process
- **Supersedes:** [#41](0041-cap-the-mention-workflow-deny-risky-tools-keep-its-permissions-read-only.md)
- **Amends:** [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md), [#39](0039-align-the-automated-code-review-with-the-actions.md), [#45](0045-post-review-summaries-through-a-stdin-heredoc-do-not-reset-the-config.md), [#49](0049-run-the-reviews-subagents-in-the-foreground.md)
- **Since then:** The review job's first step records whether its token is set and gates every later step on it, so a repository without the secret ends the job green with a notice; the marketplace pin was rechecked and is still not possible at this action version ([#142](0142-curate-the-process-material-and-confine-private-references-to-decision-records.md)).

**Context.** YNA-185, the pinning part of YNA-135, and YNA-111. The repository is private and will be published. Its workflows assumed that only the owner opens pull requests or comments; once it is public, anyone can open a pull request from a fork, open an issue and comment. Four things did not hold up under that:
- `claude.yml`, the `@claude` mention workflow, had never run an agent. Of its 328 runs (2026-11-27), 325 were skipped by its `if:`; the other 3 started the job, and the action stopped at its own trigger check ("No trigger was met for @claude") in 11–15 s. It had no author filter, so in a public repository any commenter could start it.
- The review job ran on every pull request. A run for a fork's pull request gets no repository secret and no OIDC token, so every outside pull request would have shown a failing or empty `claude-review` check.
- Every `uses:` named a mutable tag (`@v7`, `@v1`), including the action that runs in a job holding the OAuth secret and `id-token: write`. #30 and #41 had both left SHA pinning for later.
- `claude-code-review.yml` was 345 lines, 233 of them comments: incident history, cost notes and the name of another private repository.

**Decision.**
- **`claude.yml` is deleted**, not hardened. `src/ci/workflow-guards.test.ts` fails if it comes back, and fails unless `claude-code-review.yml` is the only workflow that runs `claude-code-action`. A new agent workflow needs a decision first.
- **The review runs only for pull requests from this repository.** The job's `if:` is now `github.event.pull_request.user.login != 'dependabot[bot]' && github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository`. A fork's pull request is skipped, which is the honest signal, and a maintainer reviews it locally and says so on the pull request. The guard requires that `if:` to be a plain `&&` of exactly those three conditions (an `||` is refused).
- **Every action is pinned to a commit SHA**, with the release it came from in a trailing comment. Each SHA is the commit the tag in use pointed at on 2026-11-27 (annotated tags followed to their commit); the comment names the most specific release tag at that commit:

  | Action | Was | Now |
  |---|---|---|
  | `actions/checkout` | `@v7` | `@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1` |
  | `actions/setup-node` | `@v7` | `@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0` |
  | `actions/cache` | `@v6` | `@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0` |
  | `actions/upload-artifact` | `@v7` | `@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2` |
  | `anthropics/claude-code-action` | `@v1` | `@4411a9e9b0283becf4b924f7bce360fd7756c78c # v1.0.290` |

  The existing `github-actions` entry in `.github/dependabot.yml` keeps them current: GitHub's documentation says Dependabot updates actions referenced by commit and "updates the version documentation of GitHub Actions when the comment is on the same line". The guard requires a 40-hex SHA and a `# vX.Y.Z` comment on every `uses:` line (local `./` actions excepted), and checks that the line count matches the parsed `uses:` count, so a flow-style `uses:` cannot hide from it.
- **No workflow listens to an event that runs with this repository's secrets when anyone can cause it:** `pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`. The guard fails on any of them, in any shape of `on:`.
- **The review workflow's comments are cut to the lines that say why a line must stay**, a line or two per reason, pointing at the decision that holds the history (155 lines now, 45 of them comments). The parsed YAML is identical apart from the `if:` and the `uses:` refs; the PR's report has the parsed diff.
- **`plugin_marketplaces` stays unpinned (YNA-111 stays open).** At this action version, `base-action/src/install-plugins.ts` checks each marketplace URL against `/^https:\/\/[…]+\.git$/` before the CLI sees it, so `<url>.git#<sha>`, `<url>.git@<sha>` and `<url>#<sha>` are all rejected (tested against the regex), and the action has no ref input. The comment on the line says so.

**Alternatives considered.**
- Harden `claude.yml` with an author-association filter: it had never been used, and every filter is one more thing to get right in public. Deleting it is simpler; restoring it is a decision.
- Review fork pull requests through `pull_request_target`: that hands an outsider's pull request the secret and a write-capable token. Rejected; the trigger guard forbids it.
- Pin the marketplace by cloning it at a SHA in a `run:` step and passing a local path, which the validator accepts (`./` and `/` paths): possible, but it adds a step that fetches vendor code, and it cannot be proven before merge, because the action refuses to run on a pull request that edits this workflow. Left to YNA-111 for the owner to choose.
- A drift alarm that fails the job when `permission_denials_count` is above 0 (YNA-111's other proposal): the plain run log already prints that count in the result summary, both agent steps write the same `$RUNNER_TEMP/claude-execution-output.json`, a failing alarm would turn the merge gate red on a review that did post, and it too could not be proven before merge. Not added.
- Pin only third-party actions: GitHub's own tags are just as mutable.

**Consequences.**
- On a fork's pull request `claude-review` reads "skipped", which `gh pr checks` counts as a pass. A maintainer reviews the change locally before merging, and `ci.yml` still runs as usual.
- Outsiders can still comment on a same-repository pull request, and the review command reads its comments (`gh pr view --comments`). Only a push by someone with write access starts a review, but that comment text reaches the agent. Not addressed here.
- An action bump arrives as a Dependabot `ci(deps)` pull request; by hand, resolve the tag's commit and change the SHA and the comment together.
- This change is not reviewed by its own `claude-review` run (the action refuses a pull request that edits its workflow, #30). The proof is the next same-repository pull request after merge: its `claude-review` job must run, not skip, and post both the plugin's review and a `## Broad review` comment.
- #41 is superseded: `claude.yml` is gone, while the guard test it introduced still checks every workflow. The parts of #45 (point 5) and #49 that concern `claude.yml` no longer apply to anything. #39's "do not copy this block into a public repo without re-deciding" is answered here.
