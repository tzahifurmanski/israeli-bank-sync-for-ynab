# 93. A changed patch invalidates the web build cache

- **Status:** Amended by [#140](0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md)
- **Date:** 2026-11-14
- **Area:** Providers and patches
- **Amends:** [#61](0061-carry-scraper-fixes-as-a-patch-on-the-published-library.md)
- **Since then:** A changed patch file also makes `npm run app` rebuild (`patches/` is a rebuild root), and the launcher checks that every line a patch adds is in its package, naming `rm -rf node_modules/<package> && npm install` when one is missing ([#140](0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md)).

**Context.** On 2026-11-14, right after pulling #184, every in-app OneZero code request failed with
"OTP request failed unexpectedly". #184 had changed the scrapers patch: a rotated certificate,
a TLS profile and a new `ONE_ZERO_USER_AGENT` export. The owner had pulled, installed (the
package was fully re-patched) and rebuilt with `npm run app -- --build`. The server log showed
`TypeError: Invalid value "undefined" for header "User-Agent"`, thrown before any request left
the machine.

The cause was the built bundle. It held the pre-#184 copy of
`one-zero-client-cert.js`, which has only the certificate, beside the new `android-tls.js` and
the new adapter code. webpack's persistent cache (`web/.next/cache`) treats `node_modules` as
immutable per package version (`snapshot.managedPaths`). patch-package rewrites files there in
place, and `israeli-bank-scrapers` stays pinned at 6.7.1, so the cache never saw the change.
The proof:
- A rebuild with the cache kept the stale module; the same rebuild with only `.next/cache`
  removed bundled the new one.
- A simulated patch change on a warm cache reached the bundle with this decision's change, and
  did not without it.

**Decision.** `web/next.config.ts` lists every `patches/*.patch` file as a webpack cache build
dependency (`config.cache.buildDependencies.patches`), so a changed patch invalidates the whole
persistent cache. The patch files are read when the config loads, so a new patch file is
covered too. `web/src/lib/build-cache.test.ts` pins this.

**Alternatives considered.**
- *Exclude the patched packages from `snapshot.managedPaths`.* That works per package, but
  every newly patched package would need a list entry, and forgetting one brings the bug back.
- *Clear `.next/cache` in the launcher on every `--build`.* That throws away the cache when
  nothing changed, and does not cover `npm run build` or CI.
- *Document "remove `.next/cache` after a patch change".* That is a rule nobody enforces, which
  is how this happened. CLAUDE.md already told the owner to reinstall the package, and that
  step was done.

**Consequences.**
- A patch change costs one full rebuild, which is rare.
- The worker is unaffected: it runs from source through tsx and reads `node_modules`
  directly.
- Pulling this change fixes an already stale checkout too, because `next.config` is itself a
  build dependency: the next `--build` rebuilds from scratch.
