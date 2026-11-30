/**
 * The e2e suite's two dev-server ports, from ONE place. `web/playwright.config.ts` boots its
 * servers on them, and a spec that must name both (host-guard's bind check, which probes each
 * server directly) reads them here. Defaults are the documented :3141 / :3142. E2E_PORT and
 * E2E_REALSYNC_PORT let a local run sit beside the owner's live app on :3141 without ever
 * touching it (DECISIONS #78).
 */
export const E2E_PORT = Number(process.env.E2E_PORT ?? 3141);
export const E2E_REALSYNC_PORT = Number(process.env.E2E_REALSYNC_PORT ?? 3142);
/**
 * The demo server's port (`npm run demo`, DECISIONS #129): never 3141, and not the demo's own
 * default 3151 either, so a demo the owner is running is never reused. E2E_DEMO_PORT moves it.
 */
export const E2E_DEMO_PORT = Number(process.env.E2E_DEMO_PORT ?? 3153);
