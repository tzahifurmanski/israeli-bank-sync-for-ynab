/**
 * scripts/demo-browser.ts — what the README's two capture scripts share: `demo-screenshots.ts`
 * (the four PNGs) and `demo-recording.ts` (the GIF). It runs nothing by itself.
 *
 * Both drive an already running demo and refuse anything else: the port must not be the app's
 * own (3141), and `GET /api/credentials/status` must say `demo: true` before a page is opened, so
 * neither can click through the live app. Every captured page must show the "Demo data" banner.
 *
 * The browser is Playwright's (the web workspace's `@playwright/test`), in a throwaway profile
 * Playwright creates under the OS temp directory and removes on close; never a person's own
 * profile. Playwright launches the Chromium build it pins. When that build is not installed,
 * `DEMO_SCREENSHOTS_CHROMIUM` names another Chromium, Chrome or headless-shell executable, for
 * example `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS or
 * `/usr/bin/google-chrome` on Linux. The scripts never download a browser.
 */
import { chromium, type Browser, type Page } from '@playwright/test';
import { resolve } from 'path';

/** The app's own port (`npm run app`). A capture script never drives it. */
export const APP_PORT = 3141;

/** The demo banner's exact words (`web/src/components/demo-banner.tsx`). */
export const BANNER = 'Demo data — nothing here is real, nothing is sent anywhere';

/** The environment variable that names a browser executable in place of Playwright's own. */
export const CHROMIUM_ENV = 'DEMO_SCREENSHOTS_CHROMIUM';

export interface CaptureArgs {
  port: number;
  /** `--out <path>`, resolved, or `undefined` for the script's default. */
  out: string | undefined;
}

/** `--port <n> [--out <path>]`, with the port checked: a number, and never the app's own. */
export function parseCaptureArgs(argv: readonly string[]): CaptureArgs {
  let port: number | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--port' && value !== undefined) {
      port = Number(value);
      i++;
    } else if (arg === '--out' && value !== undefined) {
      out = resolve(value);
      i++;
    } else {
      throw new Error(`unknown argument "${arg ?? ''}". Usage: --port <n> [--out <path>]`);
    }
  }
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('--port <n> is required: the port of a running `npm run demo`');
  }
  if (port === APP_PORT) {
    throw new Error(`port ${APP_PORT} is the app's own port; run the demo on a spare port`);
  }
  return { port, out };
}

/** The part of `GET /api/credentials/status` the demo check reads. */
type CredentialStatus = { status?: unknown; demo?: unknown } | null;

/** Refuses anything but a ready demo server, so a walk never clicks through the live app. */
export async function assertDemoServer(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    let body: CredentialStatus;
    try {
      const res = await fetch(`${baseUrl}/api/credentials/status`);
      body = (await res.json()) as CredentialStatus;
    } catch {
      // silent-ok: tried again until the deadline, which throws.
      body = null;
    }
    if (body?.status === 'ready' && body.demo === true) return;
    if (body !== null && body.status !== 'loading' && body.status !== 'unloaded') {
      throw new Error(`${baseUrl} is not a demo server; refusing to drive it`);
    }
    if (Date.now() > deadline) throw new Error(`no ready demo server answered on ${baseUrl}`);
    await new Promise((done) => setTimeout(done, 250));
  }
}

/** The banner must be on the page, read exactly the demo's words, and be inside the frame. */
export async function expectBanner(page: Page, viewportHeight: number): Promise<void> {
  const banner = page.getByTestId('demo-banner');
  await banner.waitFor({ state: 'visible' });
  const text = (await banner.textContent())?.trim();
  if (text !== BANNER) throw new Error(`the demo banner reads "${text ?? ''}", not "${BANNER}"`);
  const box = await banner.boundingBox();
  if (box === null || box.y < 0 || box.y + box.height > viewportHeight) {
    throw new Error('the demo banner is outside the captured frame');
  }
}

/**
 * Playwright's Chromium, or the executable `DEMO_SCREENSHOTS_CHROMIUM` names. A missing browser
 * fails with the variable to set, never with a download.
 */
export async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env[CHROMIUM_ENV];
  try {
    return await chromium.launch(executablePath ? { executablePath } : {});
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(
      `${reason}\nSet ${CHROMIUM_ENV} to a Chromium or Chrome executable for the run, for example ` +
        `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" on macOS.`,
      { cause: error }
    );
  }
}

/** The part of `sharp` the capture scripts use. Typed here: sharp is Next.js's optional dependency. */
export interface SharpInstance {
  png(options: Record<string, unknown>): SharpInstance;
  gif(options: Record<string, unknown>): SharpInstance;
  toFile(path: string): Promise<unknown>;
}
export type Sharp = (input: Buffer | Buffer[], options?: Record<string, unknown>) => SharpInstance;

/** `sharp` when it is installed (Next.js brings it on the platforms it supports), else null. */
export async function loadSharp(): Promise<Sharp | null> {
  const name = 'sharp';
  try {
    return ((await import(name)) as { default: Sharp }).default;
  } catch {
    // silent-ok: the caller says what it leaves out without this optional package.
    return null;
  }
}
