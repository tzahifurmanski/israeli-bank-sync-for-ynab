# 115. Publish a security policy and scan with CodeQL once public

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** CI and process

**Context.** The repository is being prepared for publication (YNA-188). A stranger needs to know how to report a vulnerability and what the app does and does not defend. The project also wants static analysis on every change.

**Decision.**
- `SECURITY.md` at the root states the supported versions (the latest commit on the default branch), reports through GitHub's private vulnerability reporting with no email address, the threat model, the known limits, and what is out of scope. Every claim was checked against `docs/ARCHITECTURE.md` section 11 and the code. A change to the security model updates `SECURITY.md` in the same pull request. `src/ci/community-docs.test.ts` keeps its headings and keeps an email address out.
- `.github/workflows/codeql.yml` runs CodeQL (`javascript-typescript`, build mode `none`) on every pull request, on push to `main` and weekly. It holds `contents: read` and `security-events: write` only, which is what the codeql-action README (v4.39.5) asks for, and it is pinned to commit SHAs. `src/ci/workflow-guards.test.ts` pins the triggers, permissions, timeout and the gate below.
- The job carries `if: github.event.repository.private == false`. GitHub's troubleshooting page says code scanning fails in a private repository without Code Security ("GitHub Code Security or GitHub Advanced Security must be enabled for this repository to use code scanning"), and the analyze action uploads by default. The gate makes the job skipped, not red, until publication, and opens by itself afterwards.
- `docs/reference/public-repository-settings.md` lists the repository settings to apply at publication. None has been applied.
- The accepted dependency advisories stay in [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md) and [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md). `SECURITY.md` links them. A later ticket consolidates them.

**Alternatives considered.** GitHub's code scanning default setup: it cannot be reviewed or pinned in the tree. Letting the job run and fail on the private repository: a permanently red check teaches people to ignore checks. A required CodeQL check at once: GitHub only offers a check for requiring after it has run.

**Consequences.** The CodeQL job is unproven until the first run on the public repository, so check it then. The pinned SHAs are updated by Dependabot's github-actions ecosystem if configured, otherwise by hand. If the repository gains Code Security while private, remove the `if`.
