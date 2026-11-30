# 45. Post review summaries through a stdin heredoc; do not reset the config

- **Status:** Amended by [#49](0049-run-the-reviews-subagents-in-the-foreground.md), [#51](0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md), [#112](0112-make-the-workflows-fit-for-a-public-repository.md)
- **Date:** 2026-09-27
- **Area:** CI and process
- **Original title:** `claude-review`'s silence is most likely a Bash-permission denial on the summary post — a posting note in the prompt, one full-output run to confirm it in CI, and no config reset (YNA-116, 2026-09-27)
- **Amends:** [#39](0039-align-the-automated-code-review-with-the-actions.md)
- **Since then:** The denial was not the main cause; background subagents were ([#49](0049-run-the-reviews-subagents-in-the-foreground.md)). The posting note and the decision not to reset the config stand ([#51](0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md)). Point 5 no longer applies: `claude.yml` was deleted ([#112](0112-make-the-workflows-fit-for-a-public-repository.md)).

**Context.** After #91 made `claude-review` post (DECISIONS #39), it went quiet again from about 2026-09-25. Every `claude[bot]` SUMMARY comment since #91 is the plugin's bare template, "## Code review — No issues found" (#108, #113, #115). Every other run cost the full price and posted nothing: #104, #106, #109, #111, #114, at $2.5–4.4, 10–26 turns and 7–25 permission denials. The ticket considered three causes: (a) ship-it's security-review comment tripping the plugin's step-1 "Claude already commented" stop; (b) the "🤖 Generated with Claude Code" footer reading as an "automated" PR; (c) our config drifting from the vendor's documented "Run a skill" block. The owner also proposed resetting both workflows to the installer's template (closed PR #107).

**What was measured.**
- **(a) is ruled out by timestamps.** On #104 the review run started first and the security comment was posted seven minutes later. On #106 run 1 started first and the comment was posted eight seconds later. Both comments are authored by the owner's account, not `claude[bot]`.
- **(b) can't be the cause.** The footer is off at user level in `~/.claude/settings.json`, and PRs without it (#109, #114) were silent too.
- **(c) is ruled out by #95.** On 2026-09-10, a run posted an inline finding using the SAME workflow file we have today (last edited by #96 that day). Between then and now:
  - The action moved 19dda84 → 756cc22: 16 commits, all Claude Code version bumps (2.1.267 → 2.1.283).
  - The plugin's `plugins/code-review` has no commits since 2026-08-01.
  - That #95 run also had 18 denials and printed "No buffered inline comments". Neither signal separates a working run from a silent one. The inline-comment MCP server prints that line whenever every call carried `confirmed: true`, or no call was made (vendor `src/mcp/github-inline-comment-server.ts`).
- **Local reproduction.** I ran the plugin locally on PR #114 using CI's allow and deny lists, `--setting-sources project`, Claude Code 2.1.283 and no `--comment`.
  - Result: "No issues found", 0 denials, $2.08.
  - So #114's two silent CI runs most likely failed to post the no-issues SUMMARY, not a finding.
- **Permission probes.** Read-only `gh pr view 114` commands, same allow list, print mode:
  - DENIED: `--jq "$(printf .title)"` ("cannot be statically analyzed").
  - DENIED: `--template "x `y` z"`, with backticks inside double quotes ("multiple operations").
  - DENIED: `--repo "$GITHUB_REPOSITORY"` ("simple_expansion").
  - ALLOWED: plain arguments.
  - ALLOWED: `--template 'x `y` z'` (single quotes).
  - ALLOWED: `--jq "$(cat <<'EOF' … EOF)"` (quoted heredoc), even with backticks and `$HOME` inside.
  - ALLOWED: the command followed by `<<'EOF'`, with backticks and `$HOME` in the body. That is a quoted heredoc on stdin, the `--body-file -` shape (measured during the simplify pass).

> **Correction (YNA-119, 2026-09-30): the denial was not the main cause, see #49.** The full-output runs after this PR showed 0 denials, and the review agents running in the background as the reason for the silence. The posting note stays, since the denial is real and it costs nothing.

**Diagnosis (suspected).** A summary written in markdown and passed as `gh pr comment --body "…"` almost always contains code spans, so the Bash checker refuses it. The bare "No issues found" template contains no backticks, which is why it is the only text that ever landed. The retries show up as the high denial counts. Findings go through the MCP tool, not Bash, so they escape this.

The diagnosis is proven locally only, and it has a gap. The plugin's clean-PR path prescribes a bare template with no code spans, so the theory needs the CI agent to write something richer than that template. The local #114 run did exactly that: its summary was full of code spans. That supports the theory without proving it for CI. Closing the CI half is what the full-output run below is for. That run should also show why the agent departs from the template.

**Decision.**
1. **Add a posting note to the prompt:** post a summary as `gh pr comment <PR> --body-file - <<'EOF'` (a quoted heredoc on stdin), and report a denied post instead of retrying variants.
   - There is no config-level alternative. The checker's static analysis runs before allow-rule matching, so no `--allowedTools` form admits the double-quoted shape.
   - This is guidance on HOW to post, not an instruction to post. The rule from DECISIONS #39 still holds: never add prose that overrides the command's own `--comment` gate.
2. **Turn on `show_full_output: true` for ONE post-merge run**, then remove it (YNA-119). Owner's choice: diagnose before resetting.
3. **No reset to the #107 template.** The same config posted a finding on #95, and a reset would drop the timeout, deny list, concurrency and Dependabot/draft guards for nothing.
4. **Leave `claude-code-review.yml`'s prompt ordering, allowlist and `pull-requests: write` unchanged**, so the diagnostic run isn't confounded. Aligning them with the vendor's `pull-requests: read` / MCP-only allowlist is a follow-up. #39's `docs/security.md` reading is wrong, per #41, and the permissions comment now says so.
5. **`claude.yml` keeps read-only `permissions:` and adds no `--max-turns`.** The vendor example's write set would only widen the unused `GITHUB_TOKEN` (#41). A turn cap could cut short a legitimate @claude coding task, and the 30-minute cap already bounds cost.
6. **Pin #91's two locks in the workflow guard test:** the `--comment` token on the prompt's first line, and the inline-comment MCP tool on `--allowedTools`.
7. **Record the attribution-off setting (and superpowers) in `.claude/settings.example.json`.** `.claude/settings.json` stays gitignored (#91, L2). `attribution` only affects local authoring; it does nothing in CI.

**Alternatives rejected.**
- **The config reset.** See the #95 evidence above.
- **Posting the security review after `claude-review` finishes** (a ship-it change). The timestamps show it was not the trigger, and, per the ticket's comparison, another of the maintainer's repositories posts the same comment and still gets reviews.
- **`--body "$(cat <<'EOF' … EOF)"`.** It was also measured as allowed. But it wraps the heredoc in `$(...)` and a closing `)"`, which are two more things for the model to reproduce exactly; the stdin form has neither.

**Consequences.** The acceptance test runs after merge, in YNA-119:
- The next clean PR must get a `claude[bot]` summary that contains code spans or other non-template text.
- A PR with a planted issue must get an inline comment.
- Record `permission_denials_count` and cost for each, then remove `show_full_output`.

Until then, read `claude-review`'s silence on a clean PR as this bug, not a verdict.

**Security notes** (the PR #116 security review found no CRITICAL, HIGH or MEDIUM issues):
- The full-output log masks only literal secret values, so delete that run's logs once YNA-119 has read them.
- `claude.yml`'s `actions: read` lets a later @claude run fetch such a log. That is acceptable for a single-owner repo, but review the grant again if the audience changes.
- `Bash(gh pr comment:*)` already let the agent post `--body-file <any path>` (for example `.git/config`) before this PR. The posting note widens nothing. Moving the summary post onto the MCP tool would close that route.
