/**
 * Guard: no e2e run may ever drive a REAL bank sync.
 *
 * The suite expects the simulated runner (its webServer is `next dev`, whose
 * build bakes NEXT_PUBLIC_REAL_SYNC='0'), so against the intended server these
 * routes are never called and the stubs are inert. But `reuseExistingServer`
 * reuses ANY :3141 responder — and since the PR-2 build-flavor change every
 * production build (`npm run app`) is real-sync flavored, so against a
 * forgotten production server the /sync page would POST /api/sync and scrape
 * real banks mid-test (surfaced as a LOW by the PR-2 security review).
 * Fulfilling with 503 makes the real runner fail fast — the spec then fails
 * loudly and safely instead of syncing. Mirrors the repo rule that any spec
 * exercising import must stub POST /api/sessions/:id/import.
 */
import type { Page } from '@playwright/test';

export async function blockRealSync(page: Page): Promise<void> {
  await page.route(/\/api\/sync(\/|\?|$)/, (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'e2e guard: real sync blocked (web/e2e/block-real-sync.ts)',
      }),
    })
  );
}
