# 113. An opt-in local guard keeps sensitive text from a plain push

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** CI and process

**Context.** YNA-167. The repository is being prepared for publication. CI scans the tree for secrets (DECISIONS #108), but only after a push: by then a personal term in a commit message, a branch name or an added line is already on the remote, and a push straight to `main` is possible. The part of the check that can only run on the owner's machine is a list of private terms, which cannot live in the repository.

**Decision.**
- `.githooks/pre-push` and `.githooks/commit-msg` (mode 100755) are tracked and run `scripts/git-guard.ts`, which holds no logic; the logic is in `src/ci/git-guard.ts`, where Jest runs it against throwaway git repositories. The hooks are enabled per clone with `git config core.hooksPath .githooks`. Git never enables a hook from a clone by itself, so the guard is opt-in and its absence is silent.
- pre-push refuses any push whose destination is `refs/heads/main`, deletion included. This has no override. For every other pushed ref it scans the outgoing range (`<remote sha>..<local sha>`, or every commit not on a remote-tracking ref for a new branch) for the added lines of the diffs and the commit messages, and scans the branch names (local and remote) and the paths each commit adds, changes or renames to (a deletion and a rename's old name are not scanned). A branch deletion sends nothing and is allowed.
- The private denylist is `<git common dir>/personal-denylist.txt`: one extended regex per line, matched case-insensitively, `#` lines and blank lines ignored. It lives inside the git directory, so it cannot be committed, and it is shared by every worktree. A missing file skips the check silently; an unreadable pattern blocks, because a guard that cannot read its list must not pass.
- A finding names the commit and file and line, or the message line, or "branch name", plus the pattern's NUMBER. It never prints the matched text or the pattern; a path that matches, is quoted or is not plain printable ASCII is printed as "(path hidden)". Terminal scrollback must not echo a personal term.
- gitleaks runs over the same range (`gitleaks git --log-opts … --config .gitleaks.toml --redact`) when it is installed. When it is not, the hook prints one warning and continues: CI still scans.
- `GIT_GUARD_SKIP=1` is the one override for a deliberate exception. It prints a loud warning and skips the scans. It does not reach the main refusal.
- Lint and format are not run in the hook. CI runs them, and a slow hook gets disabled.

**Alternatives considered.**
- A shared-config approach (`core.hooksPath` set by a script on `npm install`): changes git configuration behind the owner's back. Not chosen; one documented command is enough.
- Keeping the denylist in the repository, even encoded: it would publish the terms it is meant to protect.
- Server-side protection (branch protection, a push ruleset): out of scope for this ticket and not available on this private repository.
- Printing the matched text to help the author fix it: the scrollback and any pasted log would carry the term. The location is enough to find it.
- Running lint, typecheck or tests in the hook: slow hooks get bypassed, and CI covers them.

**Consequences.**
- The guard protects only a clone that ran the enable command, and `git push --no-verify` bypasses it. It is a safety net against a slip, not an access control; CI's scan and review remain the gate.
- `src/ci/git-guard.ts` imports `child_process` and is on the allow-list in `eslint.config.mjs` for that. The guard test builds its own repositories under the OS temp dir with an invented denylist.
- The hooks fail closed when `node_modules` is missing, since the script needs `tsx`. `GIT_GUARD_SKIP=1` is the way past that case; the shim then reads the pushed refs itself and still refuses `main`.
- Both the local and the remote ref name are scanned, no output names a ref, and gitleaks' output is withheld when it matches the denylist. The commit-msg scan reads comment lines too (git strips them only for editor-written messages, and a hook cannot tell; a false alarm needs a denylisted branch name or an added or changed path, which the push refuses anyway, or a staged deletion or rename-away of such a path, which needs `GIT_GUARD_SKIP=1`) and drops only git's own `commit -v` diff section: the scissors line plus git's `Do not modify or remove the line above.` line, using `core.commentChar`.
- Changing what the hooks do means changing `src/ci/git-guard.test.ts` in the same diff, which also asserts the hook files stay mode 100755 and call the shared script.
