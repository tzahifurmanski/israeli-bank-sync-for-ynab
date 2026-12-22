# 51. Run the plugin review on Opus and add a broad review

- **Status:** Amended by [#169](0169-the-broad-review-checks-this-project-s-risks-not-a-generic-list.md)
- **Date:** 2026-10-02
- **Area:** CI and process
- **Original title:** `claude-review`: run the plugin's full review on Opus, and add a broad review like the one another of the maintainer's repositories runs (YNA-119, 2026-10-02)
- **Amends:** [#30](0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md), [#39](0039-align-the-automated-code-review-with-the-actions.md), [#45](0045-post-review-summaries-through-a-stdin-heredoc-do-not-reset-the-config.md)
- **Since then:** The broad review's focus areas, copied from another repository, were rewritten to name this project's own risks; its Security items are unchanged ([#169](0169-the-broad-review-checks-this-project-s-risks-not-a-generic-list.md)).

**Context.** After #125, reviews posted again, but every one said "No issues found". The owner compared this with another of the maintainer's repositories, which gets many comments on every PR. Two separate causes, both read from the `show_full_output` logs:
- **The review was shallow.** On 3 of the 4 real runs after #125 (#130, #131, #132), the main agent ran on the action's default model, Sonnet. It launched at most the eligibility agent, then wrote "I did not run the four parallel review agents… read the diff myself". Those runs cost $0.17–0.47. Only #131's second run did the full review (7 agents, with Opus bug and validation agents, $1.51), and its validation step rejected the two candidate issues the agents raised. In #125's local runs on Opus, the review did launch its agents.
- **The plugin is high-signal by design.** It flags only code that won't compile or parse, logic that is wrong for every input, and CLAUDE.md violations it can quote, and only after a validation agent confirms each one. It explicitly excludes code quality, style, test coverage, general security, input-dependent issues and pre-existing problems. That repository runs no plugin. Its prompt is a free-form "comprehensive review" of exactly those excluded areas (plus `track_progress`), so its comments are mostly a long narrative summary with suggestions.

**Decision** (owner's choice):
1. **Plugin step:** `--model opus` for the main agent (the plugin picks its subagents' models itself), plus an execution note that only step 1 may end the review early and that a small diff still gets the full review. The guard test pins `--model opus` on the plugin step.
2. **Broad review:** a second step in the same job, after the plugin, running that repository's focus areas with this repo's CLAUDE.md as context.
   - It posts one `## Broad review` summary ending in a `<!-- claude-broad-review -->` marker, plus inline comments.
   - A plain `gh api` step counts that marker, so the broad review runs once per PR. An `opened`-only gate would lose it whenever a push cancelled the first run.
   - It runs after the plugin because the plugin's step 1 stops once Claude has commented.
   - It uses the default model, the same allow and deny lists, and the foreground env var. `track_progress` stays off (a stranded "working…" comment would be scraped by ship-it).
3. **Timeouts:** the job cap goes from 25 to 40 minutes, and ship-it's `ciReview.timeoutMinutes` from 20 to 35.

**Rejected:**
- **Replacing the plugin with the broad prompt:** that loses the validation step that filters out false positives.
- **Running the broad review in a separate job:** ship-it waits only on the `claude-review` check, so it would read the PR before the broad summary existed.

**Consequences.**
- Expect about $3–6 per PR: a full Opus-led plugin review ($1.5–4) plus one broad review per PR. That all comes out of the OAuth subscription's quota, and one #119 run already hit its weekly limit.
- After the first comment, later pushes dedup at the plugin's step 1 (the YNA-110 asymmetry), so re-read the review against the final diff.
- **Proven on #134** (2026-10-02): a planted `||`→`&&` in `isSessionDone`, closed unmerged.
  - The plugin ran every step (CLAUDE.md finder, summary agent, 4 reviewers, 2 validators; 12 turns, $0.98) and posted a validated inline finding with a committable fix.
  - The broad review posted its summary plus an inline comment on the same line ($0.10).
  - The two reviewers can comment on the same line: expect an occasional duplicate.
  - `show_full_output` was then removed, and the guard test keeps it off.
