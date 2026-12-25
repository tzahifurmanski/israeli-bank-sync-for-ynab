import type { NextConfig } from 'next';
import { readdirSync } from 'fs';
import path from 'path';
// Both import nothing relative: Next's config loader cannot follow the repository's `.js`
// specifiers, so a module loaded from here must not use one.
import { buildStampDefinitions, makeBuildStamp, type BuildStamp } from '../src/sync/build-stamp';
import { gitHead } from '../src/launcher/git-head';

/**
 * The repository's patch-package patches (`patches/*.patch`). webpack's persistent build cache
 * treats `node_modules` as immutable per package version, and patch-package rewrites files there
 * without changing a version, so a changed patch went unseen: on 2026-11-14 a rebuild kept the
 * pre-#184 OneZero cert module and every in-app code request failed with `Invalid value
 * "undefined" for header "User-Agent"`. Listing them as build dependencies makes a changed patch
 * invalidate the cache (`src/lib/build-cache.test.ts`).
 */
const PATCH_FILES = readdirSync(path.resolve(__dirname, '../patches'))
  .filter((name) => name.endsWith('.patch'))
  .map((name) => path.resolve(__dirname, '../patches', name));

/**
 * The build's identity (DECISIONS #140): the checkout's commit and the time the build started,
 * made once per process so every server compile of one build carries the same stamp, and
 * inlined into the server bundle, where `GET /api/credentials/status` returns it. `npm run app`
 * compares it with the checkout to say that an app already running is out of date. Made only
 * when webpack compiles (a build or `next dev`), never when `next start` loads this file.
 */
const stamps: { dev?: BuildStamp; build?: BuildStamp } = {};
function buildStamp(dev: boolean): BuildStamp {
  const key = dev ? 'dev' : 'build';
  return (stamps[key] ??= makeBuildStamp({
    dev,
    commit: dev ? null : gitHead(path.resolve(__dirname, '..')),
    now: Date.now(),
  }));
}

/**
 * BUNDLER: webpack, not Turbopack (DECISIONS #117). Next 16 builds and serves with Turbopack
 * unless a command says `--webpack`, and Turbopack ignores the `webpack` function below: the
 * `.js`→`.ts` aliases, the patch files as cache build dependencies (DECISIONS #93) and the
 * edge stub for the boot module. Measured on 16.4.6 without the flag: `next build`
 * refuses to start (a `webpack` config and no `turbopack` one), and `next dev` cannot resolve
 * the shared modules' `.js` imports, fails to load `instrumentation.ts` and exits. So every
 * command that builds or runs a dev server passes `--webpack` (`web/package.json`,
 * `web/playwright.config.ts`), and `src/ci/webpack-bundler.test.ts` sweeps the repository for
 * one that does not. `next start` serves the finished build and takes no bundler flag.
 */
const nextConfig: NextConfig = {
  // Lint runs separately, from the project root's ESLint flat config. Next 16 removed both
  // `next lint` and this file's `eslint` key, and `next build` no longer lints.
  experimental: {
    // Off: on every `next dev` and `next build`, Next 16.4's default (`'security'`) asks
    // registry.npmjs.org whether the installed version has an advisory. When one does, it
    // holds the build's output behind a 10-second upgrade menu in a terminal (the launcher's
    // `npm run app` build runs in one), offers to start a coding agent, and STOPS the command
    // when a coding agent runs it. A build here needs no network (DECISIONS #88) and must not
    // stop on a third party's answer. Dependabot and `npm audit` carry advisories instead.
    agentUpgrade: false,
  },
  // Off: when `next dev` (16.3+) detects a coding agent, it writes a managed block into
  // `web/AGENTS.md`, creating the file if needed, so every agent-driven e2e run would leave an
  // untracked file in the tree. This repository's agent instructions live in the root
  // AGENTS.md (CLAUDE.md imports it).
  agentRules: false,
  // The four settings below close doors (docs/decisions/0068-*). Each is pinned by
  // src/lib/security-headers.test.ts.
  poweredByHeader: false,
  // The image optimizer is OFF, which makes `/_next/image` a 404. Left on, a request for
  // `/_next/image?url=/api/…` makes Next call that route ITSELF, with the caller's method and
  // no headers, so another site's page could reach a route handler through it. The app has no
  // `next/image`; one added later is served as a plain `<img>`.
  images: { unoptimized: true },
  // `next dev` serves its own endpoints (source maps, the editor launcher, HMR) before the
  // proxy (`src/proxy.ts`) runs. Unset, Next only warns about a cross-origin request to them. An empty
  // list means block, and allow nobody beyond localhost and the bound address.
  allowedDevOrigins: [],
  // No other site may frame this one: Approve and Import write to the real budget, and inside
  // a frame they could be clicked blind. `frame-ancestors` is the current control and
  // `X-Frame-Options` the one older browsers know. There is no script policy: it would need a
  // nonce on Next's own inline scripts.
  headers() {
    return Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
      // API JSON carries bank rows and review sessions: keep it out of the browser's disk cache.
      {
        source: '/api/:path*',
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
    ]);
  },
  // Two `next dev` servers can run concurrently (web/playwright.config.ts's
  // :3141 simulated-runner server + its :3142 real-sync-flavored one) —
  // without this they'd both write to the default `.next/` and corrupt each
  // other's build cache mid-run. Only set when the env var is present, so the
  // normal single-server path (npm run dev / npm run app) is unaffected.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // React Strict Mode double-invokes mount effects under `next dev` (a dev-only
  // diagnostic — absent from production builds regardless of this setting) to
  // surface missing cleanup. That's harmless for the simulated runner (a timer,
  // no side effects) but NOT for the real runner's /sync mount effect
  // (createRealSyncRunner in sync-runner.ts): its initial `POST /api/sync` fires
  // inside the effect; before the one-job rule a double-invoke silently started TWO sync jobs
  // (two spawned sync-cli children against real banks). Now the server
  // refuses a second job (409) and the runner attaches to the running one, so
  // the double-invoke is harmless — Strict Mode stays off for the real runner
  // anyway until that is re-verified deliberately, not by accident. That
  // combination — real runner + `next dev` — is real, not hypothetical: it's
  // exactly what `NEXT_PUBLIC_REAL_SYNC=1 npm run dev:web` would do, and what
  // web/playwright.config.ts's :3142 real-sync-flavored test server does.
  // Disable Strict Mode only when the real runner is active, so the ordinary
  // simulated-runner dev experience keeps its double-invoke safety net.
  reactStrictMode: process.env.NEXT_PUBLIC_REAL_SYNC !== '1',
  env: {
    // Inlined into client code at build time. Production builds default to the REAL
    // bank-sync runner; `next dev` (Playwright's webServer, npm run dev:web) stays on
    // the simulated runner. An explicit NEXT_PUBLIC_REAL_SYNC in the environment wins
    // (e.g. =0 for a deliberately simulated production build).
    NEXT_PUBLIC_REAL_SYNC:
      process.env.NEXT_PUBLIC_REAL_SYNC ?? (process.env.NODE_ENV === 'production' ? '1' : '0'),
  },
  // 'child_process' covers sync-jobs.ts's bare specifier; 'node:child_process' covers
  // src/credentials/op-exec.ts's node:-prefixed specifier — Next.js
  // matches these as distinct literal specifiers, so both are needed.
  serverExternalPackages: ['child_process', 'node:child_process'],
  webpack: (config, { nextRuntime, dev, isServer, webpack }) => {
    // A changed patch must invalidate the persistent cache: see PATCH_FILES above.
    if (config.cache && typeof config.cache === 'object' && config.cache.type === 'filesystem') {
      config.cache.buildDependencies = {
        ...config.cache.buildDependencies,
        patches: PATCH_FILES,
      };
    }
    // The build stamp, server compiles only (no page reads it): see buildStamp above. A changed
    // value rebuilds only the module that reads it (`web/src/lib/app-build.ts`).
    if (isServer === true && webpack?.DefinePlugin) {
      config.plugins ??= [];
      config.plugins.push(
        new webpack.DefinePlugin(buildStampDefinitions(buildStamp(dev === true)))
      );
    }
    // The shared src/sync/ code uses ESM .js extension imports (e.g., './matcher.js')
    // which is correct for Node.js but Next.js bundler can't resolve them.
    // Add aliases so webpack resolves them to the actual .ts files.
    config.resolve ??= {};
    config.resolve.alias = {
      ...config.resolve.alias,
      // The setup route runs the launcher's doctor on the server.
      ...Object.fromEntries(
        [
          '../src/launcher/build-freshness',
          '../src/launcher/decide',
          '../src/launcher/doctor-checks',
          '../src/launcher/doctor-chrome',
          '../src/launcher/doctor-op',
          '../src/launcher/fs-scan',
          '../src/launcher/git-head',
          '../src/launcher/install-state',
          '../src/launcher/probe',
          '../src/launcher/running-app',
          '../src/launcher/update-notice',
          '../src/sync/build-stamp',
          '../src/sync/sync-events',
        ].map((file) => [
          path.resolve(__dirname, file + '.js'),
          path.resolve(__dirname, file + '.ts'),
        ])
      ),

      // Map the .js imports from src/sync/ to their .ts source files
      // row-approval.ts and review-merge.ts import the agent rule (DECISIONS #131).
      [path.resolve(__dirname, '../src/sync/agent-proposal.js')]: path.resolve(
        __dirname,
        '../src/sync/agent-proposal.ts'
      ),
      [path.resolve(__dirname, '../src/sync/matcher.js')]: path.resolve(
        __dirname,
        '../src/sync/matcher.ts'
      ),
      // matcher.ts is a re-export of the modules below (DECISIONS #133), all PURE, so every one
      // of them reaches client bundles through it.
      [path.resolve(__dirname, '../src/sync/money-format.js')]: path.resolve(
        __dirname,
        '../src/sync/money-format.ts'
      ),
      [path.resolve(__dirname, '../src/sync/milliunits.js')]: path.resolve(
        __dirname,
        '../src/sync/milliunits.ts'
      ),
      [path.resolve(__dirname, '../src/sync/match-criteria.js')]: path.resolve(
        __dirname,
        '../src/sync/match-criteria.ts'
      ),
      [path.resolve(__dirname, '../src/sync/match-transactions.js')]: path.resolve(
        __dirname,
        '../src/sync/match-transactions.ts'
      ),
      [path.resolve(__dirname, '../src/sync/match-tiers.js')]: path.resolve(
        __dirname,
        '../src/sync/match-tiers.ts'
      ),
      [path.resolve(__dirname, '../src/sync/import-id.js')]: path.resolve(
        __dirname,
        '../src/sync/import-id.ts'
      ),
      [path.resolve(__dirname, '../src/sync/payee-names.js')]: path.resolve(
        __dirname,
        '../src/sync/payee-names.ts'
      ),
      [path.resolve(__dirname, '../src/sync/payee-history.js')]: path.resolve(
        __dirname,
        '../src/sync/payee-history.ts'
      ),
      [path.resolve(__dirname, '../src/sync/ynab-payloads.js')]: path.resolve(
        __dirname,
        '../src/sync/ynab-payloads.ts'
      ),
      [path.resolve(__dirname, '../src/sync/row-approval.js')]: path.resolve(
        __dirname,
        '../src/sync/row-approval.ts'
      ),
      [path.resolve(__dirname, '../src/sync/provider-transaction.js')]: path.resolve(
        __dirname,
        '../src/sync/provider-transaction.ts'
      ),
      [path.resolve(__dirname, '../src/sync/types.js')]: path.resolve(
        __dirname,
        '../src/sync/types.ts'
      ),
      [path.resolve(__dirname, '../src/sync/session-writer.js')]: path.resolve(
        __dirname,
        '../src/sync/session-writer.ts'
      ),
      [path.resolve(__dirname, '../src/sync/dashboard-view.js')]: path.resolve(
        __dirname,
        '../src/sync/dashboard-view.ts'
      ),
      [path.resolve(__dirname, '../src/sync/waiting-session.js')]: path.resolve(
        __dirname,
        '../src/sync/waiting-session.ts'
      ),
      [path.resolve(__dirname, '../src/sync/sync-plan.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-plan.ts'
      ),
      [path.resolve(__dirname, '../src/sync/review-merge.js')]: path.resolve(
        __dirname,
        '../src/sync/review-merge.ts'
      ),
      [path.resolve(__dirname, '../src/sync/payee-aliases.js')]: path.resolve(
        __dirname,
        '../src/sync/payee-aliases.ts'
      ),
      // Pure (the Zustand store imports it → it reaches client bundles), like review-merge.
      [path.resolve(__dirname, '../src/sync/category-propagation.js')]: path.resolve(
        __dirname,
        '../src/sync/category-propagation.ts'
      ),
      // category-policy is PURE (matcher + the review pickers import it → client bundles).
      [path.resolve(__dirname, '../src/sync/category-policy.js')]: path.resolve(
        __dirname,
        '../src/sync/category-policy.ts'
      ),
      // product holds the display name; session-writer and op-token-item import it relatively.
      [path.resolve(__dirname, '../src/sync/product.js')]: path.resolve(
        __dirname,
        '../src/sync/product.ts'
      ),
      // category-rules is PURE (session-writer imports it → it reaches web bundles); the
      // fs-backed loader is the separate -io module, which the dashboard's config report
      // imports by its `@sync/` path (no alias needed for it, only for what it imports).
      [path.resolve(__dirname, '../src/sync/category-rules.js')]: path.resolve(
        __dirname,
        '../src/sync/category-rules.ts'
      ),
      // config-files is the ONE config validator (DECISIONS #122): server only, imported by
      // provider-rules, category-rules-io and (by path) the accounts loader.
      [path.resolve(__dirname, '../src/sync/config-files.js')]: path.resolve(
        __dirname,
        '../src/sync/config-files.ts'
      ),
      // account-names is PURE (provider-rules imports it, and the dashboard's config report
      // reaches provider-rules): the one target-name normaliser and lookup (DECISIONS #126).
      [path.resolve(__dirname, '../src/sync/account-names.js')]: path.resolve(
        __dirname,
        '../src/sync/account-names.ts'
      ),
      // rule-pattern is PURE (the shared pattern compiler, reached via category-rules).
      [path.resolve(__dirname, '../src/sync/rule-pattern.js')]: path.resolve(
        __dirname,
        '../src/sync/rule-pattern.ts'
      ),
      [path.resolve(__dirname, '../src/sync/splits.js')]: path.resolve(
        __dirname,
        '../src/sync/splits.ts'
      ),
      // calendar is PURE (matcher imports it → it reaches client bundles).
      [path.resolve(__dirname, '../src/sync/calendar.js')]: path.resolve(
        __dirname,
        '../src/sync/calendar.ts'
      ),
      // sync-windows is PURE (only imports calendar); sync-events imports its
      // ISRACARD_FAMILY, and sync-events reaches client bundles (and is imported
      // with `.js` by notifications.ts).
      [path.resolve(__dirname, '../src/sync/sync-windows.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-windows.ts'
      ),
      // failure-code imports sync-events relatively (DECISIONS #180); sync-events is also
      // imported with `.js` by notifications.ts.
      [path.resolve(__dirname, '../src/sync/sync-events.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-events.ts'
      ),
      // sync-decisions is PURE (matcher imports it → it reaches client bundles); the
      // fs-backed reader/writer is the separate -io module, server routes only.
      [path.resolve(__dirname, '../src/sync/sync-decisions.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-decisions.ts'
      ),
      [path.resolve(__dirname, '../src/sync/sync-decisions-io.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-decisions-io.ts'
      ),
      // store-file holds the read/snapshot/set-aside rules for the two single-document stores
      // (sync-decisions-io and payee-aliases both import it; server only).
      [path.resolve(__dirname, '../src/sync/store-file.js')]: path.resolve(
        __dirname,
        '../src/sync/store-file.ts'
      ),
      // The log file's one writer (DECISIONS #125): store-file and session-writer import it, and
      // it imports its path constants and redact (all server modules, but log-path is also read
      // by the browser through `@sync/log-path`).
      [path.resolve(__dirname, '../src/sync/log-file.js')]: path.resolve(
        __dirname,
        '../src/sync/log-file.ts'
      ),
      [path.resolve(__dirname, '../src/sync/log-path.js')]: path.resolve(
        __dirname,
        '../src/sync/log-path.ts'
      ),
      // What a record is and where it belongs (DECISIONS #170): log-file imports all four;
      // log-reader imports log-path and log-record (server only: it reads the log back at boot).
      [path.resolve(__dirname, '../src/sync/log-record.js')]: path.resolve(
        __dirname,
        '../src/sync/log-record.ts'
      ),
      [path.resolve(__dirname, '../src/sync/log-events.js')]: path.resolve(
        __dirname,
        '../src/sync/log-events.ts'
      ),
      [path.resolve(__dirname, '../src/sync/error-codes.js')]: path.resolve(
        __dirname,
        '../src/sync/error-codes.ts'
      ),
      [path.resolve(__dirname, '../src/sync/trace-context.js')]: path.resolve(
        __dirname,
        '../src/sync/trace-context.ts'
      ),
      [path.resolve(__dirname, '../src/sync/redact.js')]: path.resolve(
        __dirname,
        '../src/sync/redact.ts'
      ),
      // write-json-atomic is the shared on-disk JSON writer (session-writer, sync-decisions-io
      // and payee-aliases all import it — all three are webpack-bundled server modules).
      [path.resolve(__dirname, '../src/sync/write-json-atomic.js')]: path.resolve(
        __dirname,
        '../src/sync/write-json-atomic.ts'
      ),
      // The balance check (reconcile-check is PURE; its -io module reads the result files, server
      // only) and the provider-balance map it imports.
      [path.resolve(__dirname, '../src/sync/reconcile-check.js')]: path.resolve(
        __dirname,
        '../src/sync/reconcile-check.ts'
      ),
      // reconcile-check picks a card's bill with the pure bill module (decision 0163); its
      // provider-bills import is type-only, so only this one needs an alias.
      [path.resolve(__dirname, '../src/sync/reconcile-bill.js')]: path.resolve(
        __dirname,
        '../src/sync/reconcile-bill.ts'
      ),
      [path.resolve(__dirname, '../src/sync/reconcile-check-io.js')]: path.resolve(
        __dirname,
        '../src/sync/reconcile-check-io.ts'
      ),
      // reconcile-status reads sync-providers at runtime (isSyncProvider); it imports nothing
      // relative.
      [path.resolve(__dirname, '../src/sync/sync-providers.js')]: path.resolve(
        __dirname,
        '../src/sync/sync-providers.ts'
      ),
      [path.resolve(__dirname, '../src/sync/provider-balance.js')]: path.resolve(
        __dirname,
        '../src/sync/provider-balance.ts'
      ),
      // Demo mode (DECISIONS #129): the switch module, which the credential store, the YNAB
      // client, the project root and the root layout ask, the base-URL check it reuses, and the
      // network guard the boot hook installs. All server-only.
      [path.resolve(__dirname, '../src/sync/demo-mode.js')]: path.resolve(
        __dirname,
        '../src/sync/demo-mode.ts'
      ),
      [path.resolve(__dirname, '../src/sync/ynab-base-url.js')]: path.resolve(
        __dirname,
        '../src/sync/ynab-base-url.ts'
      ),
      [path.resolve(__dirname, '../src/sync/demo-net-guard.js')]: path.resolve(
        __dirname,
        '../src/sync/demo-net-guard.ts'
      ),
      // onezero-otp is imported by the /api/onezero/otp/* routes (webpack-bundled).
      [path.resolve(__dirname, '../src/sync/onezero-otp.js')]: path.resolve(
        __dirname,
        '../src/sync/onezero-otp.ts'
      ),
      // ...and onezero-otp imports its default mTLS fetch.
      [path.resolve(__dirname, '../src/sync/onezero-mtls-fetch.js')]: path.resolve(
        __dirname,
        '../src/sync/onezero-mtls-fetch.ts'
      ),
      // ...which loads the client certificate file through onezero-client-pem, which
      // registers the key with redact and re-exports the israeli-banks path pin.
      [path.resolve(__dirname, '../src/sync/onezero-client-pem.js')]: path.resolve(
        __dirname,
        '../src/sync/onezero-client-pem.ts'
      ),
      [path.resolve(__dirname, '../src/sync/redact.js')]: path.resolve(
        __dirname,
        '../src/sync/redact.ts'
      ),
      [path.resolve(__dirname, '../mcp-servers/israeli-banks/src/onezero-client-pem.js')]:
        path.resolve(__dirname, '../mcp-servers/israeli-banks/src/onezero-client-pem.ts'),
      // Also resolve the YNAB client's internal .js imports (src/ynab/)
      [path.resolve(__dirname, '../src/ynab/types.js')]: path.resolve(
        __dirname,
        '../src/ynab/types.ts'
      ),
      // src/credentials/ (reading the logins from 1Password) + its israeli-banks
      // provider-type dependency — same .js -> .ts remap as the src/sync/ block above.
      [path.resolve(__dirname, '../src/credentials/types.js')]: path.resolve(
        __dirname,
        '../src/credentials/types.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/credential-store.js')]: path.resolve(
        __dirname,
        '../src/credentials/credential-store.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/op-exec.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-exec.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/op-location.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-location.ts'
      ),
      // The one read of every login at start (DECISIONS #175).
      [path.resolve(__dirname, '../src/credentials/credential-load.js')]: path.resolve(
        __dirname,
        '../src/credentials/credential-load.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/credential-plan.js')]: path.resolve(
        __dirname,
        '../src/credentials/credential-plan.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/op-inject.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-inject.ts'
      ),
      // op-token-item (the token item the app writes, DECISIONS #162) and the single-field
      // writer it edits that item with.
      [path.resolve(__dirname, '../src/credentials/op-list.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-list.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/op-token-item.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-token-item.ts'
      ),
      [path.resolve(__dirname, '../src/credentials/op-item-field.js')]: path.resolve(
        __dirname,
        '../src/credentials/op-item-field.ts'
      ),
      [path.resolve(__dirname, '../mcp-servers/israeli-banks/src/login-source.js')]: path.resolve(
        __dirname,
        '../mcp-servers/israeli-banks/src/login-source.ts'
      ),
      [path.resolve(__dirname, '../mcp-servers/israeli-banks/src/op-name.js')]: path.resolve(
        __dirname,
        '../mcp-servers/israeli-banks/src/op-name.ts'
      ),
      [path.resolve(__dirname, '../mcp-servers/israeli-banks/src/types.js')]: path.resolve(
        __dirname,
        '../mcp-servers/israeli-banks/src/types.ts'
      ),
    };

    // EDGE COMPILE OF THE INSTRUMENTATION HOOK. `next dev` compiles `src/instrumentation.ts`
    // for the edge runtime as well as for nodejs, even though nothing here runs on the edge.
    // `next build` no longer does: the request guard is a Node.js `src/proxy.ts` since Next 16
    // (it was an edge-runtime `src/middleware.ts`, which gave the build an edge entry too).
    // Measured on Next 16.4.6 (DECISIONS #117): without this alias `next build --webpack`
    // passes, and `next dev --webpack` answers every request with a 500
    // (`UnhandledSchemeError: Reading from "node:child_process"`). So it stays, for dev.
    // `instrumentation.ts`'s `register()` bails out (`NEXT_RUNTIME !== 'nodejs'`) before
    // dynamically importing `./lib/server-boot` — but webpack's static `import()` analysis
    // still tries to resolve+bundle that target for the edge compiler regardless of the
    // runtime guard, and the real module pulls in `node:child_process` (the `op` runner,
    // via `@credentials/credential-load`) and `node:fs` (the log
    // file and the session store), which the edge runtime cannot bundle at all (hard
    // `UnhandledSchemeError`, not just a lint warning). Swap in a throw-only stub just for the
    // edge compiler pass so its module graph resolves; the nodejs compiler (and thus the real
    // boot) is untouched. The boot module is the hook's only import, so it is the only stub.
    if (nextRuntime === 'edge') {
      config.resolve.alias[path.resolve(__dirname, 'src/lib/server-boot.ts')] = path.resolve(
        __dirname,
        'src/lib/server-boot.edge-stub.ts'
      );
    }

    return config;
  },
};

export default nextConfig;
