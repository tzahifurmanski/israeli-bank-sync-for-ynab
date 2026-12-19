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
 *
 * The balance check is guarded the same way. `POST /api/reconcile/check` starts a worker that
 * signs in to a bank, so it is fulfilled with 503. `GET /api/reconcile` reads YNAB's accounts
 * with the app's YNAB token, and every dashboard load makes it: against the e2e server's fake
 * token it would reach the REAL YNAB API (tests never do), so it is fulfilled with an empty
 * list, which the screens show as no chips. Every non-demo spec that loads the app arms this
 * guard (the demo's stand-in YNAB serves its own accounts, so `demo.spec.ts` does not).
 *
 * The reconcile writes are guarded too. `POST /api/reconcile/<account>` marks rows `reconciled`
 * in YNAB and `POST /api/reconcile/<account>/cleared` changes a row's cleared status, so every
 * POST under `/api/reconcile/` is fulfilled with 503 (DECISIONS #157). Playwright runs the
 * route registered LAST first, so this stub goes before the check stub, which keeps its own
 * message for its path.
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
  await page.route('**/api/reconcile/**', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'e2e guard: reconcile write blocked (web/e2e/block-real-sync.ts)',
      }),
    });
  });
  await page.route(/\/api\/reconcile\/check(\?|$)/, (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'e2e guard: real balance check blocked (web/e2e/block-real-sync.ts)',
      }),
    })
  );
  await page.route(/\/api\/reconcile(\?|$)/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accounts: [] }),
    })
  );
}
