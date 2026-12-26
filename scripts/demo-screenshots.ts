/**
 * scripts/demo-screenshots.ts — regenerates the README's screenshots from a RUNNING demo.
 *
 * It starts nothing. Start a fresh demo first, on a spare port (never 3141, the app's own):
 *
 *   npm run demo -- --port 3961 --no-open                    # terminal 1; Ctrl-C stops it
 *   node --import tsx scripts/demo-screenshots.ts --port 3961   # terminal 2
 *
 * Run it as `node --import tsx`, never under the `tsx` CLI: it owns a browser process
 * (DECISIONS #83). Then stop the demo, which removes its temporary files.
 *
 * It refuses a server that is not a demo (`GET /api/credentials/status` must say `demo: true`),
 * so it can never click through the live app. It drives Playwright (the web workspace's
 * `@playwright/test`) at a fixed viewport, 1440x900 at device scale 2 in the light theme, along
 * the same walk as `web/e2e/demo.spec.ts`: Dashboard → Sync all (the shared sign-in and the
 * same-bank pause) → Review → the import dialog. Each page is checked for the "Demo data"
 * banner before it is captured. Nothing is imported: the walk stops at the dialog.
 * `scripts/demo-recording.ts` records the README's GIF along a longer walk that does import.
 *
 * Output: four PNGs in `docs/images/` (`--out <dir>` to change), then a palette-quantised
 * re-encode through `sharp` when it is installed (Next.js brings it), so each stays well under
 * the size cap `src/ci/readme-assets.test.ts` holds the README's images to.
 *
 * There is no dark variant: the app keeps its light look on a computer set to dark mode.
 *
 * Playwright launches the Chromium build it pins. When that build is not installed, point
 * `DEMO_SCREENSHOTS_CHROMIUM` at another Chromium, Chrome or headless-shell executable for the
 * run (`scripts/demo-browser.ts`, shared with the recording script).
 *
 * Usage: node --import tsx scripts/demo-screenshots.ts --port <n> [--out <dir>]
 */
import { type Locator, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, renameSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  assertDemoServer,
  expectBanner,
  launchBrowser,
  loadSharp,
  parseCaptureArgs,
} from './demo-browser.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VIEWPORT = { width: 1440, height: 900 };

async function capture(page: Page, outDir: string, name: string): Promise<void> {
  await page.mouse.move(0, VIEWPORT.height - 1);
  await page.waitForFunction('document.fonts.status === "loaded"');
  await page.waitForTimeout(400); // transitions, toasts and focus scrolling settle
  // The banner scrolls with the page: bring it back into the frame (a no-op at the top).
  await page.getByTestId('demo-banner').scrollIntoViewIfNeeded();
  await expectBanner(page, VIEWPORT.height);
  const file = join(outDir, name);
  await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
  await optimise(file);
  console.log(`[screenshots] ${file} (${Math.round(statSync(file).size / 1024)} KB)`);
}

const row = (page: Page, text: string): Locator =>
  page.locator('tr[data-row-id]').filter({ hasText: text });

/**
 * Re-encodes a PNG with a 256-colour palette when `sharp` is installed; keeps it otherwise. No
 * dithering, as for the GIF: with it, a long white list came out as a beige-and-blue weave.
 */
async function optimise(file: string): Promise<void> {
  const sharp = await loadSharp();
  if (sharp === null) {
    console.warn(`[screenshots] sharp is not installed; ${file} is kept as captured`);
    return;
  }
  const temporary = `${file}.tmp.png`;
  await sharp(readFileSync(file))
    .png({ palette: true, quality: 90, effort: 10, compressionLevel: 9, dither: 0 })
    .toFile(temporary);
  renameSync(temporary, file);
}

async function walk(page: Page, outDir: string): Promise<void> {
  // ── Dashboard → Sync all ──
  await page.goto('/');
  await expectBanner(page, VIEWPORT.height);
  await page.getByRole('button', { name: 'Sync all accounts' }).click();

  // ── Sync: the second Max login waits out the same-bank pause, counted down on screen ──
  await page.waitForURL(/\/sync$/);
  await page.getByText(/Waiting \d+ s before the next Max sign-in/).waitFor({ timeout: 30_000 });
  await capture(page, outDir, 'demo-sync.png');

  const reviewCta = page.getByRole('button', { name: /^Review \d+ transactions$/ });
  await reviewCta.waitFor({ timeout: 60_000 });

  // ── Dashboard with every account waiting for review (the sync has finished) ──
  await page.goto('/');
  const reviewAll = page.getByRole('button', { name: 'Review all' });
  await reviewAll.waitFor();
  await capture(page, outDir, 'demo-dashboard.png');

  // ── Review, as it arrives: suggestions with their source, rows that need a category ──
  await reviewAll.click();
  await page.waitForURL(/\/review\?accounts=/);
  await row(page, 'מגה בית אילת').waitFor();
  await capture(page, outDir, 'demo-review.png');

  // ── Import: accept a split, ignore one, categorise the toy shop, approve the rest ──
  const store = row(page, 'מגה בית אילת');
  await store.getByRole('button', { name: 'Set up split' }).click();
  await page
    .locator('tr[data-split-editor-for="מגה בית"]')
    .getByRole('button', { name: 'Save split' })
    .click();
  await store.getByRole('button', { name: /Split · 2 lines/ }).waitFor();
  await store.getByRole('button', { name: 'Approve' }).click();
  await row(page, 'מעסיק - החזר מקדמה').getByRole('button', { name: 'Ignore' }).click();
  const toys = row(page, 'צעצועי ירח');
  await toys.first().getByText('Select category...').click();
  // In the picker's dialog: the review filter lists every category as an option too.
  await page.getByRole('dialog').getByRole('option', { name: '🎲 Kids & Toys' }).click();
  await toys.first().getByRole('button', { name: 'Approve' }).click();
  const approve = page.locator('tr[data-row-id] button[aria-label="Approve"]:not([disabled])');
  for (let guard = 0; guard < 40 && (await approve.count()) > 0; guard++) {
    await approve.first().click();
  }
  // The "Applied … to 1 more transaction" toast would sit on the footer: let it time out.
  await page.locator('[data-sonner-toast]').first().waitFor({ state: 'detached', timeout: 20_000 });
  await page.getByRole('button', { name: /^Import \d+ to YNAB/ }).click();
  await page.getByRole('alertdialog').waitFor();
  await capture(page, outDir, 'demo-import.png');
  await page.keyboard.press('Escape');
}

async function main(): Promise<void> {
  const { port, out } = parseCaptureArgs(process.argv.slice(2));
  const outDir = out ?? join(ROOT_DIR, 'docs', 'images');
  const baseUrl = `http://localhost:${port}`;
  await assertDemoServer(baseUrl);
  mkdirSync(outDir, { recursive: true });

  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      baseURL: baseUrl,
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      colorScheme: 'light',
      locale: 'en-US',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await walk(page, outDir);
  } finally {
    await browser.close();
  }
}

main().catch((error: unknown) => {
  console.error('[screenshots]', error instanceof Error ? error.message : error);
  process.exit(1);
});
