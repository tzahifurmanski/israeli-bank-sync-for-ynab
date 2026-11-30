# 61. Carry scraper fixes as a patch on the published library

- **Status:** Amended by [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md), [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)
- **Date:** 2026-02-16
- **Area:** Providers and patches
- **Since then:** A changed patch now invalidates the web build cache: every `patches/*.patch` is a webpack build dependency, after a stale cached module broke the in-app OneZero refresh ([#93](0093-a-changed-patch-invalidates-the-web-build-cache.md)). The patch moved to 6.13.0 with seven hunks, adding a skip of the Isracard/Amex card-balance page, and the `@puppeteer/browsers` patch was retired ([#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md)).
- **Recorded:** Retrospectively, on 2026-10-05. The decision was made in pull request 17 and not written down at the time. This record is assembled from the sources listed at the end.

**Context.** The scraper library always fetched from the start date through a month past today. Each extra month is another request to the card company, and one provider blocks an IP address for days after too many requests. The app needed to stop a fetch at a chosen end date, and the library had no such option.

**Decision.** Change the library in place with `patch-package`. The changes live in a patch file under `patches/` and are applied on every install. The dependency stays the published package.

**Alternatives considered.** The patch document lists three paths without choosing between them: propose the change upstream, keep the patch long term, or fork. A fork is listed only as the fallback, under the heading "If patch maintenance becomes too complex". No reason for a patch over a fork is recorded for this first change. A later decision does give one: a fork dependency "would unpin the version and orphan the three existing hunks" ([#46](0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md)).

**Consequences.**
- A patch is written against one version's compiled output, so the dependency is pinned to an exact version and kept out of the grouped Dependabot update ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)).
- A new version is a deliberate migration: regenerate the patch, then the owner syncs one real account, because CI cannot reach a bank ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)).
- The patch has grown to five changes: the end date in two files, a longer wait for Hapoalim's login redirect, the OneZero client certificate ([#46](0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md)), and detection of a wrong Visa Cal password. A second patch fixes a loading crash in `@puppeteer/browsers` on Node 26.
- After the patch file changes, `npm install` alone leaves the installed library half patched. Remove the installed package first.
- `mcp-servers/israeli-banks/src/patches.test.ts` checks that the changes are applied and behave.
- The migration past version 6.7.1 is still owed (YNA-72).

**Sources.** `docs/patches/README.md`; `docs/patches/israeli-bank-scrapers-enddate.md`; `docs/STATUS.md`; `CLAUDE.md`, section "MCP Servers"; commit `5489536`.
