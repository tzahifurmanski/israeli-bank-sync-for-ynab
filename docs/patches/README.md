# Patches Documentation

This directory contains documentation for patches applied to third-party libraries used in the Israeli Bank Sync for YNAB project.

## israeli-bank-scrapers endDate Patch

We maintain one patch for `israeli-bank-scrapers` v6.13.3, the exact version `mcp-servers/israeli-banks/package.json` pins (DECISIONS #97, #159). It started as an optional `endDate` parameter that reduces unnecessary API calls, and the same file now carries ten hunks:

1. `lib/helpers/dates.js`: the `endDate` parameter.
2. `lib/scrapers/base-isracard-amex.js`: pass `endDate` through.
3. `lib/scrapers/hapoalim.js`: a 120 s post-login redirect wait.
4. OneZero: mTLS client certificate handling, Android TLS fingerprint, User-Agent and the `idToken` login (several files). The patch holds no key material: the hunk reads the app's certificate and key from the user's local `config/onezero-client.pem` (DECISIONS #119).
5. `lib/scrapers/visa-cal.js`: wrong-password detection.
6. `lib/scrapers/base-scraper-with-browser.js`: wait out a Cloudflare challenge in `navigateTo`.
7. `lib/scrapers/base-isracard-amex.js`: skip the card-balance page.
8. `lib/scrapers/base-isracard-amex.js`: keep each card's bills.
9. `lib/scrapers/visa-cal.js`: keep the card-level bill.
10. `lib/scrapers/base-isracard-amex.js`: say what a refused first sign-in step answered.

[UPSTREAM.md](./UPSTREAM.md) says for each one whether upstream has the change and when ours can be dropped. The file structure is in the [technical documentation](./israeli-bank-scrapers-enddate.md#patch-file-structure). There is no second patch: the `@puppeteer/browsers` one was retired with 6.13.0.

### Quick Links

- **[Upstream status](./UPSTREAM.md)** - per hunk: what it does, why, what upstream has, and when to drop it

- **[Technical Documentation](./israeli-bank-scrapers-enddate.md)** - Comprehensive documentation of the patch, including:
  - Problem statement and motivation
  - Technical implementation details
  - Performance metrics and real-world impact
  - Usage examples and edge cases
  - Testing and verification steps
  - Maintenance and upgrade procedures

### Quick Summary

**Problem:** The library always fetches from `startDate` through `today + 1 month`, regardless of what users need.

**Solution:** Add optional `endDate` parameter to cap the date range.

**Impact:**
- 50% fewer API calls for historical syncs
- 50% faster scraping
- Significantly reduced HTTP 429 risk (critical for Isracard)
- 100% backward compatible

**Status:** ✅ Implemented, tested, and running in production

### For Contributors

If you're interested in contributing this patch to the upstream `israeli-bank-scrapers` repository:

1. **Review:** Read the [technical documentation](./israeli-bank-scrapers-enddate.md) to understand the implementation
2. **Discuss:** Open an issue upstream first to gauge the maintainers' interest, and check [UPSTREAM.md](./UPSTREAM.md) for a pull request that already covers the change
3. **Prepare:** Fork the repository and apply the changes (reference the patch file at `/patches/israeli-bank-scrapers+6.13.3.patch`)
4. **Submit:** Open the pull request against upstream's source, not its compiled `lib/`
5. **Follow up:** Be responsive to feedback and open to API design changes

### For Maintainers

If you're maintaining this project and need to work with the patch:

- **Apply patch:** Auto-applied via `patch-package` on `npm install`
- **Regenerate patch:** `npx patch-package israeli-bank-scrapers` (after manual changes to node_modules)
- **Verify patch:** `npm run test --workspace=mcp-servers/israeli-banks` (`src/patches.test.ts`; it must also go red under `npx patch-package --reverse`)
- **Upgrade library:** See "Patch Maintenance" section in [technical docs](./israeli-bank-scrapers-enddate.md#patch-maintenance)

### Patch Location

- **Patch file:** `/patches/israeli-bank-scrapers+6.13.3.patch`
- **Implementation:** `/mcp-servers/israeli-banks/src/scraper-client.ts` (client-side integration)
- **Tests:** `/mcp-servers/israeli-banks/src/scraper-client.test.ts` (endDate filtering test)

---

For questions or issues with the patch, refer to the [technical documentation](./israeli-bank-scrapers-enddate.md) or the project's rules in [AGENTS.md](../../AGENTS.md) and setup detail in [setup-and-integrations.md](../reference/setup-and-integrations.md).
