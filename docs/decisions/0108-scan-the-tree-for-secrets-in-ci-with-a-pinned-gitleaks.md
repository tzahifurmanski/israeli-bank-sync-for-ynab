# 108. Scan the tree for secrets in CI with a pinned gitleaks

- **Status:** Amended by [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md)
- **Date:** 2026-11-27
- **Area:** CI and process
- **Since then:** [#119](0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) removed the OneZero key from the patch and, with it, the one allowlist entry. `.gitleaks.toml` now allowlists nothing, and `ci-gates.test.ts` accepts zero entries while keeping every rule for an entry.

**Context.** YNA-178. This repo handles bank and YNAB credentials, and nothing in CI looked for a secret that had been committed by mistake. `.gitignore` covered named live files under `config/` only, so a new live file or a browser capture (`.har`, `.trace.zip`) could be committed unnoticed. A first local scan of the tree found exactly one hit: a private key inside `patches/israeli-bank-scrapers+6.13.0.patch`, which is the OneZero client certificate the patch's mTLS hunk carries on purpose (it is third-party, the same one the upstream scraper ships). YNA-182 removes it.

**Decision.**
- `ci.yml`'s `unit-gates` job runs `gitleaks dir . --config .gitleaks.toml --redact --no-banner` on the checked-out tree, before `npm ci`. The tree, not the history.
- gitleaks is a release binary pinned by version (8.30.1) and verified against the SHA-256 in the release's own checksums file, taken from the file and confirmed by hashing the downloaded tarball. It is not `gitleaks/gitleaks-action`, which needs a licence key for some accounts.
- `.gitleaks.toml` extends the default rules and has one allowlist entry: that patch file, for the `private-key` rule only. Each entry is one file plus a reason; a directory, a glob, a regex over content or an entry that names no rule is wrong. `src/ci/ci-gates.test.ts` fails on all of them, and on a `ci.yml` that no longer runs the scan with `--config .gitleaks.toml`.
- `.gitignore` tracks under `config/` only `*.example.json` and `*.schema.json`, and ignores `*.har` and `*.trace.zip`.

**Alternatives considered.**
- `gitleaks/gitleaks-action`: licence key for organisation accounts. Not chosen.
- A separate job: another runner start for a seconds-long step. A step in `unit-gates` keeps the job count (DECISIONS #95).
- Scanning history: the history is not the thing a pull request adds, and the patch key would be flagged in every old commit with no way to allowlist it by file.
- Allowlisting the patch with `patches/**` or a content regex: it would hide a real key in a future patch.

**Consequences.**
- When YNA-182 removes the certificate from the patch, delete the allowlist entry in the same change; the guard test currently requires at least one entry, so update it in that change too.
- A fake token-shaped fixture that trips a rule gets its own single-file entry, named to the rule, with a reason. None was needed on 2026-11-27.
- Upgrading gitleaks means changing the version and the checksum together. The download step runs only on the Linux runner, so a typo in it shows on the first CI run, not locally.
