# 117. Move to Next.js 16 on webpack; the request guard becomes a proxy

- **Status:** Amended by [#136](0136-web-takes-the-base-strictness-flags-one-module-formats-every-amount.md)
- **Date:** 2026-11-27
- **Area:** Web app and review
- **Amends:** [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md), [#68](0068-bind-to-loopback-and-check-the-host-header-on-every-request.md)
- **Since then:** `web/tsconfig.json` extends `tsconfig.strict.json`, and Next 16 leaves a tsconfig with `extends` alone, so `next build` and `next dev` no longer rewrite it (point 6). Only `web/next-env.d.ts` still flips and is restored after a dev run ([#136](0136-web-takes-the-base-strictness-flags-one-module-formats-every-amount.md)).

**Context.** Four postcss advisories (one high) had stood open since 2026-09-02. Next 15 pins its own postcss at exactly `8.4.31`, no 15.x ships a fixed one, and an npm `overrides` pin cannot reach a workspace package's dependency in this repository ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md), addendum). [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md) accepted them until a deliberate Next 16 migration and named them its trigger. `npm audit` also listed three advisories against `next` itself (`<=16.3.0-preview.10`). Ticket YNA-73.

The official upgrade guide (nextjs.org/docs/app/guides/upgrading/version-16, read 2026-11-27) and the 16.0 and 16.4 release posts list the changes. These touch this app:
- Turbopack is the default for `next dev` and `next build`. `next.config.ts` has a `webpack` function: the `.js`→`.ts` aliases for the shared `src/**` modules, the patch files as cache build dependencies ([#93](0093-a-changed-patch-invalidates-the-web-build-cache.md)), and the edge stub for the credentials module.
- The `middleware` file convention is deprecated and renamed `proxy`. A proxy always runs in the Node.js runtime. The edge runtime stays available only under the deprecated name, which Next says it will remove.
- `next lint` and the config's `eslint` key are removed, and `next build` no longer lints.
- Synchronous `params`, `searchParams`, `cookies()` and `headers()` are removed.
- `next dev` writes to `.next/dev`, and a lockfile stops two `next dev` or `next build` runs on one output directory.
- The minimum Node version is 20.9, and the App Router builds on React 19.2 features (next's peer range stays `^18.2.0 || ^19.0.0`).
- Image optimizer defaults change.
- 16.3 and 16.4 add two defaults, found in the installed source. `agentUpgrade` (default `'security'`) makes every `next dev` and `next build` ask registry.npmjs.org about advisories. When the installed version has one, it holds the output behind a 10-second upgrade menu in a terminal, or stops the command when a coding agent runs it. `agentRules` (default on) makes `next dev` write a managed block into `web/AGENTS.md` when it detects a coding agent.

**Decision.**
1. **`next` `^15.5.28` → `^16.4.6`**, the latest stable on the day. Its postcss is `8.5.23`. React stays at 19.3.1, which 16.4 supports. The lockfile changes only `next`, `@next/env`, the `@next/swc-*` binaries, `@swc/helpers` (0.5.15 → 0.5.23) and next's own postcss (8.4.31 → 8.5.23).
2. **Keep webpack.** Every command that builds or runs a dev server passes `--webpack`: the `dev` and `build` scripts in `web/package.json` and both Playwright servers. `src/ci/webpack-bundler.test.ts` sweeps the repository for a `next dev` or `next build` without it. `next start` takes no bundler flag. The evidence, measured on 16.4.6:
   - Without the flag, `next build` refuses to start: "This build is using Turbopack, with a `webpack` config and no `turbopack` config."
   - Without the flag, `next dev` runs on Turbopack. Turbopack does not resolve the shared modules' `.js` specifiers. It reported 17 "Module not found" errors (`./op-exec.js`, `./types.js`, `../../mcp-servers/israeli-banks/src/types.js`, …), then failed to load `instrumentation.ts` and exited 1.
   - The [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md) guard still holds under 16 with webpack. After a warm build, the bundled scraper module was edited in `node_modules` and the build rerun. The cached old module stayed in the bundle, so webpack still treats `node_modules` as immutable. A blank line was then appended to the patch file and the build rerun. The edit reached the bundle (`.next/server/chunks/830.js`). Both changes were reverted.
   Turbopack would need the aliases rewritten as `turbopack.resolveAlias` entries. It has no counterpart to a webpack cache build dependency that has been proven here. It was not adopted.
3. **`web/src/middleware.ts` becomes `web/src/proxy.ts`, and its function becomes `proxy`.** The two checks are unchanged and in the same order: a loopback `Host`, then the cross-site rule with its top-level-navigation exception. There is still no `matcher`, and the host is still read from the header. The runtime moves from edge to Node.js, which Next fixes for a proxy. The build's `functions-config-manifest.json` lists it as `/_middleware`, `runtime: nodejs`, matcher `^.*$`. The old name would still run on the edge, but it prints a deprecation warning on every build and dev start, and Next has announced its removal. The proof that the behaviour is unchanged:
   - The renamed unit test (`proxy.test.ts`) passes unmodified apart from the name.
   - `web/e2e/host-guard.spec.ts` passes its proxy cases against the `next dev --webpack` server, with real HTTP and forged headers.
   - A production server (`next start -p 3961 -H 127.0.0.1`, fake credentials, throwaway root) answered as follows. `GET /` with a loopback `Host`: 200. `Host: evil.example`: 403 `request rejected: unexpected Host header`, on a page, an API route and a static chunk alike. A cross-site API GET: 403. A cross-site top-level navigation to `/`: 200. A same-origin `GET /api/sessions`: 200 with `Cache-Control: no-store`. Every response carried `X-Frame-Options: DENY`. `/_next/image` answered 404. `lsof` showed the server listening on `127.0.0.1` only.
4. **The production build no longer compiles `instrumentation.ts` for the edge**, because nothing runs there. `next dev` still does: without the `credentials.edge-stub.ts` alias, `next dev --webpack` answered every request with a 500 (`UnhandledSchemeError: Reading from "node:child_process"`). The alias stays, for dev.
5. **Config:**
   - The removed `eslint` key is gone. Lint was already the root ESLint flat config, and nothing ran `next lint`.
   - `experimental.agentUpgrade: false`. A build here needs no network ([#88](0088-self-host-the-web-fonts-never-fetch-them-from-google.md)) and must not stop or prompt on a third party's answer. Advisories reach us through Dependabot and `npm audit`.
   - `agentRules: false`. An agent-driven e2e run would otherwise leave an untracked `web/AGENTS.md`. This repository's agent instructions are in CLAUDE.md.
6. **Generated files.** Next 16 makes two mandatory changes to `web/tsconfig.json`, committed here: `jsx: react-jsx`, plus the suggested `.next/dev/types/**/*.ts` include. `next-env.d.ts` now holds double-quoted `import` lines that flip between `.next/types` and `.next/dev/types` on every build and dev run. It joins `.prettierignore`, as ESLint already ignored it. The committed copy is the `next build` one.
7. **Dependabot** keeps ignoring `next` majors. Its comment now says 16 is the current major.

**Checked and unaffected.**
- Route handlers already `await params`, and the pages use the client hooks. Nothing calls `cookies()` or `headers()`.
- `images.unoptimized` stays, so the new image defaults do not apply.
- The `headers()` config is unchanged, `no-store` included.
- The fonts are self-hosted. A clean `next build` passed with outbound network denied (`sandbox-exec`; `curl` under the same profile failed).
- `NEXT_PUBLIC_REAL_SYNC` is still inlined when the config loads. The production build carries `"1"`, read from `required-server-files.json`. The two e2e dev servers still split simulated and real-sync.
- `distDir` from `NEXT_DIST_DIR` still keeps the two dev servers apart. Each has its own `dev/` and lockfile.
- `.next/BUILD_ID`, which the launcher's freshness check reads, is where it was.
- Node 22+ (26 in CI) satisfies Next's 20.9 minimum.

**Audit** (`npm audit`, before → after): 40 (27 moderate, 13 high) → 38 (26 moderate, 12 high). The `postcss` advisories (high: GHSA-qx2v-qp2m-jg93, GHSA-6g55-p6wh-862q, GHSA-fxqj-rqcc-2cmp, GHSA-r28c-9q8g-f849) and the `next` advisories (moderate: GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-pc58-hwjq-p385) are gone. The rest are the puppeteer, jest, eslint and vite chains [#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md) and [#97](0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md) already describe.

**Alternatives considered.**
- *Port to Turbopack.* This means `turbopack.resolveAlias` for some 30 aliases and a dev-time answer for the edge stub. It also means finding out whether Turbopack's persistent cache notices a patch-package rewrite of a pinned package, the exact failure [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md) recorded. None of that is needed to clear the advisories, and none of it was proven. Revisit it as its own change, with the [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md) experiment repeated under Turbopack.
- *Keep `middleware.ts` on the edge.* It still works on 16, but it is deprecated, warns on every build, and Next has announced its removal. The guard needs nothing the edge runtime offers. Moving now, with the behaviour proven at runtime, is cheaper than moving under a removal deadline.
- *An npm `overrides` pin on postcss under Next 15.* Measured not to work in this workspaces repository ([#28](0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md)). Not retried.

**Consequences.**
- The request guard is `web/src/proxy.ts`. A test or doc that names `middleware.ts` is stale. Never give the proxy a `matcher`, and never add a `web/src/middleware.ts` beside it: Next refuses to build with both.
- A command that runs `next dev` or `next build` must say `--webpack`. Under Turbopack the webpack function is ignored, and with it [#93](0093-a-changed-patch-invalidates-the-web-build-cache.md)'s guarantee.
- After a dev run, `web/tsconfig.json` and `web/next-env.d.ts` change as before, so restore them with `git checkout`. The realsync server adds its `.next-realsync` includes.
- Every build prints `Experiments (use with caution): ⨯ agentUpgrade`, which only says the experiment is off. Tailwind's "Found 1 warning while optimizing generated CSS" predates this change: main's Next 15 build prints it too. It comes from a class name inside a comment in `status-badge.tsx`.
- Playwright on this machine: `chromium` 50 passed and 1 failed, `chromium-realsync` 8 passed, no retries. The one failure is "neither server listens on a non-loopback interface". It expects `refused` from every non-loopback IPv4 address. A VM bridge interface here has its subnet's network address (the `.0` one), which answers `EADDRNOTAVAIL` on any port, a free one included. The real interfaces answered `ECONNREFUSED` on both ports, and `lsof` showed both dev servers on `127.0.0.1` only. The spec's classification treats an unconnectable address as a failure. That is unrelated to Next and is not changed here.
