/**
 * scripts/demo-recording.ts — records the README's demo GIF from a RUNNING demo (DECISIONS #144).
 *
 * It starts nothing. Start a FRESH demo first, on a spare port (never 3141, the app's own):
 *
 *   npm run demo -- --port 3961 --no-open                       # terminal 1; Ctrl-C stops it
 *   node --import tsx scripts/demo-recording.ts --port 3961     # terminal 2
 *
 * Run it as `node --import tsx`, never under the `tsx` CLI: it owns a browser process
 * (DECISIONS #83). It uses the demo up, because the walk imports: stop the demo afterwards, and
 * start a new one to record again.
 *
 * The walk is the README's story, in one take: the dashboard → Sync all (filmed in real time
 * and played about four times faster) → review: pick a category for a row that needs one (it
 * fills the same shop's other row), approve it, then "Approve high-confidence" → the import dialog → the import → the calm
 * dashboard. Between the bulk approval and the import dialog the script settles the rest off
 * camera (a split, an ignore, the last approvals), so the import reads 21 rows as in the
 * end-to-end walk. The import goes to the demo's stand-in YNAB: the script refuses a server
 * that is not a demo (`scripts/demo-browser.ts`), and checks the "Demo data" banner on every
 * page it films. A drawn cursor shows where each click lands; headless screenshots have none.
 *
 * Frames are Playwright screenshots at 1280x850, device scale 1, light theme, each held for a
 * chosen time. `sharp` (Next.js brings it; the screenshot script uses it too) joins them into
 * one looping GIF with a shared palette and no dithering, which keeps flat UI colours flat and
 * the file small. `src/ci/readme-assets.test.ts` holds the GIF to its own size cap.
 *
 * Browser: Playwright's pinned Chromium, or `DEMO_SCREENSHOTS_CHROMIUM` (see demo-browser.ts).
 *
 * Usage: node --import tsx scripts/demo-recording.ts --port <n> [--out <file.gif>]
 *        [--frames <dir>] (also write every frame as a PNG there, to look at them one by one)
 */
import { type Locator, type Page } from '@playwright/test';
import { mkdirSync, statSync } from 'fs';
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
// Tall enough for the review screen's first toy-shop row to clear the bar at the bottom.
const VIEWPORT = { width: 1280, height: 850 };

/** A GIF frame delay is in hundredths of a second, and browsers slow anything under 20 ms. */
const MIN_DELAY_MS = 40;

/** The sync is filmed every `SYNC_SAMPLE_MS` and each sample shown for `SYNC_FRAME_MS`. */
const SYNC_SAMPLE_MS = 700;
const SYNC_FRAME_MS = 80;

/** A cursor glide is `MOVE_STEPS` frames of `MOVE_FRAME_MS`; a press is one frame. */
const MOVE_STEPS = 5;
const MOVE_FRAME_MS = 40;
const PRESS_MS = 180;

/**
 * Where the cursor rests on the dashboard, at the start and the end: an empty spot, right of
 * the headline and above the summary tiles, whichever buttons the header shows.
 */
const RESTING = { x: 1000, y: 160 };

/** A cursor drawn into the page: an arrow that follows the mouse, with a ring on a press. */
const CURSOR_SCRIPT = `(() => {
  const ID = '__demo_recording_cursor';
  const element = () => {
    let el = document.getElementById(ID);
    if (!el) {
      el = document.createElement('div');
      el.id = ID;
      el.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;' +
        'z-index:2147483647;display:none;';
      el.innerHTML =
        '<div data-ring style="position:absolute;left:-14px;top:-14px;width:28px;height:28px;' +
        'border-radius:50%;background:rgba(99,91,255,0.25);border:2px solid rgba(99,91,255,0.7);' +
        'display:none"></div>' +
        '<svg width="22" height="28" viewBox="0 0 22 28" style="position:absolute;left:-2px;top:-1px">' +
        '<path d="M2 1 L2 22 L7.5 17 L11 25.5 L14.5 24 L11 15.8 L18.5 15.8 Z" fill="#111" ' +
        'stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    }
    if (!el.isConnected) document.documentElement.appendChild(el);
    return el;
  };
  addEventListener('mousemove', (event) => {
    const el = element();
    el.style.display = 'block';
    el.style.transform = 'translate(' + event.clientX + 'px,' + event.clientY + 'px)';
    el.querySelector('[data-ring]').style.display = 'none';
  }, true);
  addEventListener('mousedown', () => {
    element().querySelector('[data-ring]').style.display = 'block';
  }, true);
  addEventListener('mouseup', () => {
    element().querySelector('[data-ring]').style.display = 'none';
  }, true);
})();`;

interface Frame {
  png: Buffer;
  delayMs: number;
}

/** What `moveTo` reads of an element in the page; these scripts are checked without DOM types. */
interface HitElement {
  tagName: string;
  ownerDocument: { elementFromPoint(x: number, y: number): HitElement | null };
  contains(other: HitElement): boolean;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}

/** The frames of the recording, and the drawn cursor's position. */
class Reel {
  readonly frames: Frame[] = [];
  private cursor = RESTING;

  constructor(private readonly page: Page) {}

  /** One frame of what is on screen now, shown for `delayMs`. */
  async shot(delayMs: number): Promise<void> {
    const png = await this.page.screenshot({ animations: 'disabled', caret: 'hide' });
    this.frames.push({ png, delayMs: Math.max(MIN_DELAY_MS, Math.round(delayMs)) });
  }

  /** A held frame, once the page has settled: fonts loaded, the banner in place. */
  async hold(delayMs: number): Promise<void> {
    await this.page.waitForFunction('document.fonts.status === "loaded"');
    await this.page.waitForTimeout(250); // transitions and toasts settle
    await expectBanner(this.page, VIEWPORT.height);
    await this.shot(delayMs);
  }

  /**
   * Puts the drawn cursor at `at` (by default where it was) without filming. A new page starts
   * without one, and a click made off camera leaves it where that click was.
   */
  async place(at = this.cursor): Promise<void> {
    await this.page.mouse.move(at.x, at.y);
    this.cursor = at;
  }

  /** Glides the cursor to the middle of `target`, filming the way. */
  async moveTo(target: Locator): Promise<void> {
    await target.scrollIntoViewIfNeeded();
    // A sticky bar can lie over a target the browser counts as in view, and the press would
    // land on the bar. Scrolling would take the banner out of the frame, so say it instead:
    // the fix is a frame tall enough to show the target (`VIEWPORT`).
    const cover = await target.evaluate((el: HitElement) => {
      const rect = el.getBoundingClientRect();
      const top = el.ownerDocument.elementFromPoint(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2
      );
      return top === null || el.contains(top) || top.contains(el) ? null : top.tagName;
    });
    if (cover !== null) {
      throw new Error(`the click target ${String(target)} is under a <${cover.toLowerCase()}>`);
    }
    const box = await target.boundingBox();
    if (box === null) throw new Error('a click target has no box on screen');
    const to = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const from = this.cursor;
    for (let i = 1; i <= MOVE_STEPS; i++) {
      const t = i / MOVE_STEPS;
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      await this.page.mouse.move(
        from.x + (to.x - from.x) * eased,
        from.y + (to.y - from.y) * eased
      );
      await this.shot(MOVE_FRAME_MS);
    }
    this.cursor = to;
  }

  /** Glides to `target`, presses (the ring shows in one frame), and clicks. */
  async click(target: Locator): Promise<void> {
    await this.moveTo(target);
    await this.page.mouse.down();
    await this.shot(PRESS_MS);
    await this.page.mouse.up();
  }

  /** Films the page every `SYNC_SAMPLE_MS` until `done` is visible, each sample fast-forwarded. */
  async filmUntil(done: Locator, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await done.isVisible())) {
      if (Date.now() > deadline) throw new Error('the sync did not finish in time');
      const started = Date.now();
      await this.shot(SYNC_FRAME_MS);
      await this.page.waitForTimeout(Math.max(0, SYNC_SAMPLE_MS - (Date.now() - started)));
    }
  }
}

const row = (page: Page, text: string): Locator =>
  page.locator('tr[data-row-id]').filter({ hasText: text });

/** The review's remaining work, off camera: accept the split, ignore one, approve the rest. */
async function settleTheRest(page: Page): Promise<void> {
  const store = row(page, 'מגה בית אילת');
  await store.getByRole('button', { name: 'Set up split' }).click();
  await page
    .locator('tr[data-split-editor-for="מגה בית"]')
    .getByRole('button', { name: 'Save split' })
    .click();
  await store.getByRole('button', { name: /Split · 2 lines/ }).waitFor();
  await store.getByRole('button', { name: 'Approve' }).click();
  await row(page, 'מעסיק - החזר מקדמה').getByRole('button', { name: 'Ignore' }).click();
  const approve = page.locator('tr[data-row-id] button[aria-label="Approve"]:not([disabled])');
  for (let guard = 0; guard < 40 && (await approve.count()) > 0; guard++) {
    await approve.first().click();
  }
  if ((await approve.count()) > 0) throw new Error('rows were left to approve');
  // Every toast has to time out before the next frame, or one would sit on the footer.
  await page.locator('[data-sonner-toast]').first().waitFor({ state: 'detached', timeout: 30_000 });
  await page.evaluate('window.scrollTo(0, 0)');
}

async function walk(page: Page, reel: Reel): Promise<void> {
  // ── Dashboard: eight demo accounts, nothing synced yet ──
  await page.goto('/');
  await reel.place(RESTING);
  await reel.hold(1000);
  await reel.click(page.getByRole('button', { name: 'Sync all accounts' }));

  // ── Sync: every bank at once, the second Max sign-in waits out its pause ──
  await page.waitForURL(/\/sync$/);
  await expectBanner(page, VIEWPORT.height);
  const reviewCta = page.getByRole('button', { name: /^Review \d+ transactions$/ });
  await reel.filmUntil(reviewCta, 90_000);
  await reel.hold(600);
  await reel.click(reviewCta);

  // ── Review: suggestions with their source, and rows that need a category ──
  await page.waitForURL(/\/review\?accounts=/);
  await row(page, 'צעצועי ירח').first().waitFor();
  await reel.place();
  await reel.hold(1000);
  const toys = row(page, 'צעצועי ירח').first();
  await reel.click(toys.getByText('Select category...'));
  // In the picker's dialog: the review filter lists every category as an option too.
  const option = page.getByRole('dialog').getByRole('option', { name: '🎲 Kids & Toys' });
  await option.waitFor();
  await reel.hold(400);
  await reel.click(option);
  await reel.hold(800); // the pick fills the shop's other row, with an undo
  // The toast lies over the row's buttons: wait, off camera, until it has left.
  await page.waitForFunction('document.querySelector("[data-sonner-toast]") === null', null, {
    timeout: 30_000,
  });
  await reel.click(toys.getByRole('button', { name: 'Approve' }));
  await reel.hold(300);
  await reel.click(page.getByRole('button', { name: 'Approve high-confidence' }));
  await reel.hold(800);

  // ── Off camera: the split, the ignore and the last approvals ──
  await settleTheRest(page);

  // ── Import: the dialog sums up what will be written, then the stand-in YNAB takes it ──
  const importButton = page.getByRole('button', { name: /^Import \d+ to YNAB/ });
  await importButton.waitFor();
  await reel.place();
  await reel.hold(350);
  await reel.click(importButton);
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await reel.hold(1200);
  await reel.click(dialog.getByRole('button', { name: /^Import \d+ Transactions?/ }));
  await page.getByText('All set!').waitFor({ timeout: 30_000 });
  await reel.hold(900);

  // ── A calm dashboard (the way back is off camera) ──
  await page
    .getByRole('button', { name: /Back to dashboard/ })
    .last()
    .click();
  await page.waitForURL(/\/$/);
  await page.getByText('accounts up to date').waitFor();
  await page.getByRole('heading', { level: 1, name: /Everything's in sync/ }).waitFor();
  await reel.place(RESTING);
  await reel.hold(1600);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const framesAt = argv.indexOf('--frames');
  const framesDir = framesAt === -1 ? undefined : argv[framesAt + 1];
  if (framesAt !== -1) {
    if (framesDir === undefined) throw new Error('--frames needs a directory');
    argv.splice(framesAt, 2);
  }
  const { port, out } = parseCaptureArgs(argv);
  const file = out ?? join(ROOT_DIR, 'docs', 'images', 'demo.gif');
  const baseUrl = `http://localhost:${port}`;
  await assertDemoServer(baseUrl);
  const sharp = await loadSharp();
  if (sharp === null) {
    throw new Error('sharp is not installed (Next.js brings it); run `npm install` and retry');
  }

  const frames = await record(baseUrl);

  if (framesDir !== undefined) {
    mkdirSync(framesDir, { recursive: true });
    for (const [i, frame] of frames.entries()) {
      const name = `${String(i).padStart(3, '0')}-${frame.delayMs}ms.png`;
      await sharp(frame.png)
        .png({})
        .toFile(join(resolve(framesDir), name));
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  await sharp(
    frames.map((frame) => frame.png),
    { join: { animated: true }, limitInputPixels: false }
  )
    .gif({
      delay: frames.map((frame) => frame.delayMs),
      loop: 0,
      colours: 256,
      dither: 0,
      effort: 10,
      interFrameMaxError: 4,
      reuse: true,
    })
    .toFile(file);
  const seconds = frames.reduce((sum, frame) => sum + frame.delayMs, 0) / 1000;
  const size = statSync(file).size;
  console.log(
    `[recording] ${file}: ${frames.length} frames, ${seconds.toFixed(1)} s, ` +
      `${(size / 1024 / 1024).toFixed(2)} MB`
  );
}

/** Opens the browser, walks the demo and returns the frames; the browser is always closed. */
async function record(baseUrl: string): Promise<Frame[]> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      baseURL: baseUrl,
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      colorScheme: 'light',
      locale: 'en-US',
    });
    await context.addInitScript(CURSOR_SCRIPT);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const reel = new Reel(page);
    await walk(page, reel);
    return reel.frames;
  } finally {
    await browser.close();
  }
}

main().catch((error: unknown) => {
  console.error('[recording]', error instanceof Error ? error.message : error);
  process.exit(1);
});
