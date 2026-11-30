import { defineConfig, devices } from '@playwright/test';
import { E2E_DEMO_PARENT, E2E_ROOT, ensureE2eDemoParent, ensureE2eRoot } from './e2e/e2e-root';
import {
  E2E_DEMO_PORT as DEMO_PORT,
  E2E_PORT as PORT,
  E2E_REALSYNC_PORT as REALSYNC_PORT,
} from './e2e/e2e-ports';

/**
 * E2E config for the Transaction Review web app.
 * Boots the real dev server (next dev on :3141) as the verification
 * environment, then runs the specs in ./e2e against it.
 *
 * A SECOND dev server (next dev on :3142) boots real-sync-flavored: its
 * build inlines NEXT_PUBLIC_REAL_SYNC=1 (see web/next.config.ts), so /sync
 * renders the REAL runner UI, which can reach phase: 'error' /
 * errorType: 'tokenExpired' — unreachable under the simulated runner the
 * :3141 server always uses under `next dev`. Only `*.realsync.spec.ts` specs
 * run against it (chromium-realsync project below), and those specs stub
 * every network edge that matters (POST /api/sync, GET /api/sync/status, the
 * OneZero OTP routes) — no real fetch or phone call ever happens.
 * NEXT_DIST_DIR keeps the two `next dev` processes from sharing `.next/`,
 * which would corrupt one server's build cache while the other rebuilds.
 *
 * CI profile: GitHub Actions sets CI=true (.github/workflows/ci.yml, `e2e` job).
 * Everything keyed on `CI` below is CI-only — a local run is unchanged.
 */
const CI = !!process.env.CI;
// Both dev servers: the first `/` compile + Google Fonts fetch on a cold runner take a while.
const WEB_SERVER_TIMEOUT = CI ? 180_000 : 120_000;

// The two ports come from ONE place, e2e/e2e-ports.ts, which the specs read too. Defaults are
// the documented :3141 / :3142; E2E_PORT and E2E_REALSYNC_PORT let a local run sit beside the
// owner's live app on :3141 without ever touching it.

// The suite's OWN project root: both servers boot with YNAB_SYNC_PROJECT_ROOT
// pointing at it, so config/accounts.json, data/sessions and the decisions ledger never touch
// the checkout's real files. Created here (idempotently) because Playwright starts the web
// servers before globalSetup runs; globalSetup then recreates it empty. See e2e/e2e-root.ts.
ensureE2eRoot();
// The demo project's launcher creates its own root inside this directory (see below).
ensureE2eDemoParent();

export default defineConfig({
  testDir: './e2e',
  // Recreates the e2e root and refuses to run against a server that is not this suite's own.
  globalSetup: './e2e/global-setup.ts',
  // github: inline PR annotations on the failing line; html: uploaded as a workflow
  // artifact (never auto-opened — there is no browser on the runner).
  reporter: CI ? [['list'], ['github'], ['html', { open: 'never' }]] : [['list']],
  // A stray `test.only` must fail CI rather than silently shrink the suite.
  forbidOnly: CI,
  // The retry classifies the failure (flaky vs failed) and captures a trace (`trace:
  // 'on-first-retry'`) for root-causing — it no longer quietly absorbs a cold-compile
  // stall (see `failOnFlakyTests` below): a stall that only passes on retry still fails
  // the job; timeouts (below) are the actual stall mitigation. A retried test runs in a
  // NEW worker, so a seeding spec's beforeAll re-seeds the e2e root (globalSetup runs once
  // per run, not per worker) and the failed worker's afterAll has already cleaned up.
  retries: CI ? 1 : 0,
  // The retry above still runs — so a cold-compile stall is still diagnosable from
  // the report/trace — but a test that only passes on retry now fails the run
  // instead of going green. Every "flaky" entry in the CI report is owed a root
  // cause (AGENTS.md, "A test that passes only on retry is a product bug"), not a
  // retry to absorb.
  failOnFlakyTests: CI,
  // `next dev` compiles each route on its first request; on the runner that can
  // exceed the 30s default (many specs already carry explicit 20–30s waits for it).
  timeout: CI ? 60_000 : 30_000,
  expect: { timeout: CI ? 10_000 : 5_000 },
  fullyParallel: false,
  // One worker: every spec — across BOTH projects/servers — shares the single
  // e2e project root's config/accounts.json + data/sessions on disk (both dev servers
  // read/write the SAME root, web/e2e/e2e-root.ts), which the seeding specs
  // overwrite and clear. Parallel workers would stomp those shared files mid-test,
  // regardless of which server/project a given spec runs against.
  // (fullyParallel:false only serializes WITHIN a file.)
  workers: 1,
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      // realsync specs need the :3142 real-sync-flavored server — see chromium-realsync; the
      // demo spec needs the demo server — see chromium-demo.
      testIgnore: [/\.realsync\.spec\.ts$/, /\/demo\.spec\.ts$/],
    },
    {
      name: 'chromium-realsync',
      use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${REALSYNC_PORT}` },
      testMatch: /\.realsync\.spec\.ts$/,
    },
    {
      // `npm run demo` (DECISIONS #129): the production build, the real sync worker and the
      // real import route, on invented data behind the stand-in YNAB. globalSetup refuses to
      // run this project against anything but a demo server (`assertDemoServer`).
      name: 'chromium-demo',
      use: { ...devices['Desktop Chrome'], baseURL: `http://localhost:${DEMO_PORT}` },
      testMatch: /\/demo\.spec\.ts$/,
    },
  ],
  webServer: [
    {
      // `-H 127.0.0.1`: same bind as `npm run dev` (web/package.json), with the port taken
      // from PORT. Pinned by src/ci/loopback-bind.test.ts. `--webpack`: Next 16 serves with
      // Turbopack otherwise, without next.config.ts's webpack aliases (DECISIONS #117; pinned
      // by src/ci/webpack-bundler.test.ts). Same for the second server.
      command: `npx next dev --webpack -p ${PORT} -H 127.0.0.1`,
      url: `http://localhost:${PORT}`,
      reuseExistingServer: !CI,
      timeout: WEB_SERVER_TIMEOUT,
      // Boot hermetically: YNAB_SYNC_FAKE_CREDENTIALS short-circuits the ONE `op read`
      // instrumentation.ts does at server boot (see web/src/lib/credentials.ts), so
      // specs never pop a real 1Password prompt or fail because 1Password is locked.
      // Playwright merges this with `process.env` when spawning (`...process.env,
      // ...this._options.env` in its WebServerPlugin) — no need to spread it here.
      // NB `reuseExistingServer: !CI` means ANY responder on this port gets reused as-is —
      // including a `npm run app`/`next start` PRODUCTION server, which is always
      // real-sync flavored and has real credentials behind it. globalSetup refuses to go
      // on against such a server (e2e/own-server-guard.ts). With the live app on :3141, run
      // the suite on other ports instead: E2E_PORT=3951 E2E_REALSYNC_PORT=3952.
      env: { YNAB_SYNC_FAKE_CREDENTIALS: '1', YNAB_SYNC_PROJECT_ROOT: E2E_ROOT },
    },
    {
      // `-H 127.0.0.1`: without it `next dev` listens on every network interface. The :3141
      // server gets the same flag from `npm run dev` (web/package.json). Pinned by
      // src/ci/loopback-bind.test.ts.
      command: `npx next dev --webpack -p ${REALSYNC_PORT} -H 127.0.0.1`,
      url: `http://localhost:${REALSYNC_PORT}`,
      reuseExistingServer: !CI,
      timeout: WEB_SERVER_TIMEOUT,
      // Same hermetic-boot reasoning as the :3141 server above, plus:
      //   NEXT_PUBLIC_REAL_SYNC=1 — inlined at next.config.ts eval time, so /sync
      //     renders the real (not simulated) runner UI even under `next dev`.
      //   NEXT_DIST_DIR — a separate build dir so this server's `next dev` process
      //     doesn't fight the :3141 one over `.next/` (see file-level comment above).
      env: {
        YNAB_SYNC_FAKE_CREDENTIALS: '1',
        YNAB_SYNC_PROJECT_ROOT: E2E_ROOT,
        NEXT_PUBLIC_REAL_SYNC: '1',
        NEXT_DIST_DIR: '.next-realsync',
      },
    },
    {
      // The demo launcher itself, exactly as `npm run demo` runs it (DECISIONS #129): it builds
      // `web/.next` when there is none (CI), starts its stand-in YNAB and `next start` on
      // 127.0.0.1, and creates its OWN temporary project root inside E2E_DEMO_PARENT (never the
      // e2e root, and never the checkout). On teardown its SIGINT stops the server and removes
      // that root. The first build makes this the slowest server to come up.
      command: `node --import tsx ../scripts/demo.ts --no-open --port ${DEMO_PORT} --root-parent "${E2E_DEMO_PARENT}"`,
      url: `http://localhost:${DEMO_PORT}`,
      reuseExistingServer: !CI,
      timeout: CI ? 420_000 : 300_000,
      gracefulShutdown: { signal: 'SIGINT', timeout: 20_000 },
    },
  ],
});
