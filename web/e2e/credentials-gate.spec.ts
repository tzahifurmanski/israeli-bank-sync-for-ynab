import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * Hermetic-boot smoke test for YNAB_SYNC_FAKE_CREDENTIALS (see
 * web/src/lib/credentials.ts + web/playwright.config.ts's webServer env).
 * With the fake-credentials mode active, `instrumentation.ts`'s startup
 * `loadCredentials()` never shells out to `op` and the state is immediately
 * `'ready'` — so `credentials-gate.tsx` never renders its blocking overlay
 * and `GET /api/credentials/status` reports `ready` right away. This is
 * what lets the rest of the Playwright suite run without 1Password.
 */

test('GET /api/credentials/status reports ready under fake-credentials mode', async ({ page }) => {
  const res = await page.request.get('/api/credentials/status');
  expect(res.ok()).toBe(true);
  const body = await res.json();
  expect(body.status).toBe('ready');
  expect(body.bankItemNames).toEqual(['Fake-Item']);
});

test('the credentials gate never blocks the dashboard', async ({ page }) => {
  await page.goto('/');

  // The blocking overlay (unloaded/loading/error) never appears.
  await expect(page.getByText('Connecting to 1Password…')).toHaveCount(0);
  await expect(page.getByText(/1Password is locked/)).toHaveCount(0);

  // Real app content renders underneath (whatever dashboard state applies).
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('a credentials load error blocks the app and Unlock 1Password & Retry recovers', async ({
  page,
}) => {
  // Mutable across the two request phases: while 'error' the gate never sees a
  // ready status; flipping to 'ready' lets subsequent /status calls fall through
  // to the real (fake-credentials) dev server, which reports 'ready' — see the
  // hermetic-boot test above. The flip happens ONLY inside the reload POST
  // handler below (not standalone before the click) — a background poll tick
  // firing between "set up the stub" and "click retry" must NOT be able to
  // heal the gate on its own, or this test would pass even if the retry
  // button's onClick were completely broken.
  let mode: 'error' | 'ready' = 'error';
  let reloadPosts = 0;

  await page.route('**/api/credentials/status', async (route) => {
    if (mode === 'error') {
      await route.fulfill({
        json: {
          status: 'error',
          errorKind: 'read',
          errorMessage: 'op read failed: 1Password is locked',
        },
      });
      return;
    }
    await route.continue();
  });

  // The retry handler never reads the reload response body — only that the
  // POST resolves — so an empty object is a faithful enough stub. Recovery is
  // gated on THIS POST actually firing: only here does `mode` flip to 'ready',
  // so the subsequent status refetch (whether the handler's own immediate
  // `refresh()` or the next background poll tick) is what then sees ready.
  await page.route('**/api/credentials/reload', (route) => {
    reloadPosts += 1;
    mode = 'ready';
    return route.fulfill({ json: {} });
  });

  await page.goto('/');

  // Blocking overlay: errorKind 'read' headline, the redacted message, and the
  // autofocused retry button. `role="alert"` per the ARIA spec takes its name
  // from `aria-label`/`aria-labelledby` only (never content), so `getByRole`'s
  // `name` option can't match this text-content headline — filter by text
  // instead, which also disambiguates from Next's own empty route-announcer
  // div (also `role="alert"`).
  const headline = page
    .getByRole('alert')
    .filter({ hasText: '1Password is locked or the credentials note is missing' });
  await expect(headline).toBeVisible();
  await expect(page.getByText('op read failed: 1Password is locked')).toBeVisible();
  const retryButton = page.getByRole('button', { name: 'Unlock 1Password & Retry' });
  await expect(retryButton).toBeVisible();
  await expect(retryButton).toBeFocused();

  // Children withheld: the dashboard's own heading never mounts behind the overlay.
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

  // Recover: click the retry button. It POSTs /api/credentials/reload — the
  // ONLY place `mode` flips to 'ready' — then refetches status, which now
  // reports ready and lifts the overlay.
  await retryButton.click();

  await expect(headline).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 10_000 });
  expect(reloadPosts).toBe(1);
});

test('a dirty credential change shows the unsaved-change banner, and Retry save clears it once persisted', async ({
  page,
}) => {
  // Mutable across the two request phases, same pattern as the error-recovery
  // test above: `dirty` flips to false ONLY inside the persist POST handler
  // (not standalone before the click), so a background poll tick landing
  // between "stub set up" and "click Retry save" cannot heal the banner on
  // its own — the click has to be what does it.
  let dirty = true;
  let persistPosts = 0;

  await page.route('**/api/credentials/status', async (route) => {
    await route.fulfill({
      json: { status: 'ready', bankItemNames: ['Fake-Item'], dirty },
    });
  });

  // The retry-save handler never reads the persist response body — only that
  // the POST resolves — so an empty-ish payload is a faithful enough stub.
  await page.route('**/api/credentials/persist', (route) => {
    persistPosts += 1;
    dirty = false;
    return route.fulfill({ json: { persisted: true } });
  });

  await page.goto('/');

  // Non-blocking banner (exact copy from credentials-gate.tsx) + the app
  // rendering underneath it, unlike the blocking error overlay above.
  const banner = page.getByText('A credential change is not yet saved to 1Password.');
  await expect(banner).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const retryButton = page.getByRole('button', { name: 'Retry save' });

  // Click Retry save (auto-waits for it to be actionable) — the ONLY place
  // `dirty` flips to false — then the handler's own refresh() (or the next
  // poll tick) sees it and the banner clears.
  await retryButton.click();

  await expect(banner).toHaveCount(0);
  expect(persistPosts).toBe(1);
});

test('a dirty flip that lands while a focus-triggered poll is held is still caught by a coalesced refetch', async ({
  page,
}) => {
  // `holdNext` is armed explicitly, AFTER the app is confirmed ready (see below) — so it's
  // guaranteed to be consumed by the next /status request and nothing earlier (the initial
  // mount fetch, which must already have resolved for the heading to be visible at all).
  let holdNext = false;
  let dirty = false;

  // A Node-side deferred the held request awaits — released explicitly, below, only once the
  // second `page.evaluate(focus)` has definitely returned. This guarantees the ordering (the
  // second focus is dispatched before the held request can resolve); a fixed wall-clock delay
  // does not — on a runner that stalls past the delay, the hold would end FIRST, the second
  // focus would start a fresh fetch after the flip (not a coalesce), and the test would pass
  // for the wrong reason.
  let releaseHeld!: () => void;
  const heldReleased = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });

  await page.route('**/api/credentials/status', async (route) => {
    if (holdNext) {
      holdNext = false;
      // Snapshot the PRE-flip value for this request's own response — a real in-flight GET
      // can't see a write that happens after it was already sent. Flip the server-side state
      // now (so any LATER request sees dirty), then hold the connection open until the test
      // explicitly releases it: if we read `dirty` AFTER that instead, this one request would
      // already report the flip on its own and the test would pass even with no coalescing
      // at all.
      const responseDirty = dirty;
      dirty = true;
      await heldReleased;
      await route.fulfill({
        json: { status: 'ready', bankItemNames: ['Fake-Item'], dirty: responseDirty },
      });
      return;
    }
    await route.fulfill({ json: { status: 'ready', bankItemNames: ['Fake-Item'], dirty } });
  });

  await page.goto('/');

  // Wait for the app to actually be ready before relying on the focus listener — it's added
  // by a passive `useEffect` keyed on the gate's OWN `ready` commit. The level-1 heading here
  // isn't part of that commit at all: it's rendered by the dashboard (components/dashboard/
  // dashboard.tsx / app/page.tsx), a separate component that mounts only once the gate has
  // already rendered `ready` AND the dashboard has completed its own `GET /api/dashboard`
  // round trip — real network time, far more than React needs to flush an effect from the
  // earlier commit. And even if that reasoning were ever wrong, this can't produce a false
  // pass: a first focus landing before the listener exists would just leave `holdNext` armed
  // with the request never sent, and the `waitForRequest` below would time out loudly instead
  // of silently continuing.
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  // Arm the hold, then drive the first focus that triggers (and holds) that /status request.
  // `waitForRequest` confirms the request actually left the page before we fire the second
  // focus below — without it, the two `page.evaluate` calls could race the real IPC round
  // trip that delivers the request to this route handler.
  holdNext = true;
  const heldRequest = page.waitForRequest('**/api/credentials/status');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await heldRequest;

  // A second focus lands while that fetch is still held — this must coalesce into a
  // follow-up request that starts once the first settles, not be dropped. Only release the
  // held request once this `evaluate()` has returned, so the second focus is guaranteed to
  // have already been dispatched — ordering guaranteed, not a race against a fixed delay.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  // Start waiting for the follow-up /status request BEFORE releasing the held one, with a
  // SHORT bound. The 45s ready-poll's phase is set by whenever THIS page's gate happened to
  // commit `ready` — on a slow/cold CI boot that could be anywhere — so a bare "wait up to 5s
  // for the banner" would not actually prove coalescing: a coincidental periodic tick could
  // land inside that wider window and produce the very same visible banner even on the old
  // drop-on-flight code, with no coalesced refetch involved at all. Requiring the follow-up to
  // ARRIVE within 2s of release narrows that residual risk to a ~2s coincidence against a 45s
  // tick — implausible, not literally impossible — rather than leaving it as wide as
  // "sometime in the next five seconds". Not tighter: the follow-up is a few CDP hops plus a
  // microtask chain (~tens of ms locally), and with `failOnFlakyTests` a bound a loaded CI
  // runner occasionally misses would turn the job red.
  const followUp = page.waitForRequest('**/api/credentials/status', { timeout: 2_000 });
  releaseHeld();
  await followUp;

  // The banner reflects that follow-up's response; 5s here is just render/round-trip
  // headroom, not the thing proving coalescing — `followUp` already did that above.
  const banner = page.getByText('A credential change is not yet saved to 1Password.');
  await expect(banner).toBeVisible({ timeout: 5_000 });
});
