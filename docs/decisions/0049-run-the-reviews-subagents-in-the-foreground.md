# 49. Run the review's subagents in the foreground

- **Status:** Amended by [#112](0112-make-the-workflows-fit-for-a-public-repository.md)
- **Date:** 2026-09-30
- **Area:** CI and process
- **Original title:** Make `claude-review`'s subagents run in the foreground: print mode exits before background agents report (YNA-119, 2026-09-30)
- **Amends:** [#39](0039-align-the-automated-code-review-with-the-actions.md), [#45](0045-post-review-summaries-through-a-stdin-heredoc-do-not-reset-the-config.md)
- **Since then:** `claude.yml`, which got the same `env:`, was deleted ([#112](0112-make-the-workflows-fit-for-a-public-repository.md)). Both review steps keep it.

**Context.** #45's `show_full_output` run was meant to confirm a Bash denial in CI. The nine review runs after it showed something else. On #119, #120, #121 and #124 the main agent launched the plugin's review agents, got "Async agent launched successfully", and ended its turn with "I'll wait for the four background review agents…". Print mode then ended the session. The action reports `success`, the agents' findings are never read, and nothing is posted. These runs took 10–11 turns and cost $2.4–2.6, or 2–4 turns and $0.31–0.35 when only the eligibility agent had been launched. `permission_denials` was empty on every run that printed it.

The only posts in that window came from runs that launched no subagents: #123 reviewed the diff itself in 5 turns, and #121's second run said "I didn't run the four parallel review agents". One run (#119) failed on the OAuth subscription's weekly limit, which is a quota problem and not this one. The runs before #116 had the same shape (10–26 turns, $2.5–4.4, silent), but their logs have no transcript, so that part is inference.

**Upstream.** All three issues are open, and each was checked with `gh issue view`:
- anthropics/claude-code-action#1852 (2026-09-23): background subagents leave the review silently empty. Its date matches our ~09-25 onset.
- anthropics/claude-code#85275: the code-review plugin's eligibility check launches as a background agent, and the run ends at the end of the turn.
- anthropics/claude-code#94392: `claude -p` exits `success` with its own background subagents still running.

**Decision.** Two measures, both on `claude-code-review.yml`:
- A step `env: CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'`, which is documented to make subagent spawns synchronous. It reaches Claude because the action spreads `process.env` into the SDK env (vendor `base-action/src/parse-sdk-options.ts`).
- An agent note in the prompt, after the posting note: launch agents with `run_in_background: false`, and finish the whole command before ending the turn. The variable is reported not to cover fork subagents (anthropics/claude-code#69030), which is why the note is needed as well.

`claude.yml` gets the same `env:`, because its agent runs in print mode too. `src/ci/workflow-guards.test.ts` pins the variable on every agent step (point 5). Remove both measures once #1852 ships.

**Verified locally on this PR (#125), Claude Code 2.1.285, CI's allow and deny lists, no `--comment`.** Don't pass `--max-budget-usd`: the model can see the cap, and with it both runs skipped the agents to stay inside it.
- Baseline: 6 agents, 4 of them async. The stream had **4 `result` events**: "Waiting on the remaining three reviewers.", "Two reviewers still running.", "One reviewer left.", and finally the verdict. The local CLI keeps waking up on task notifications, but the action stops at the FIRST `result` (#1852's title), which is exactly the CI failure.
- With the fix: 5 agents, 0 async, **1 `result` event** carrying the verdict ("No issues found"), 9 turns, $3.05.

**Why not reinstall from scratch** (the owner's suggestion). A reinstall would bring back the same action, plugin and CLI, and so the same exit. #121 and #123 posted through today's App, token, permissions and allow list, which proves that path works. The reset would also drop the timeout cap, the deny list and the other guards, and fix nothing.

**Consequences.**
- `show_full_output` stays on for two post-merge verification runs, one on a clean PR and one on a PR with a planted issue. Then it is removed, the L2 guard is added, and the logs are deleted.
- Foreground agents still run in parallel when they are launched in one message, but the main agent now waits for them, so a run takes longer and costs what a real review costs (about $2–4). The 25-minute cap still bounds it.
- A silent run is now read by its final `result` text, not by its denial count.
