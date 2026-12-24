/**
 * `npm run doctor`'s Chrome check (DECISIONS #149): is the Chrome build Puppeteer pins installed,
 * and does it start? Both, because the installer once left a build that exists and does not
 * start (docs/patches/israeli-bank-scrapers-enddate.md, step 5), and only a launch shows that.
 *
 * Nothing here locates Chrome: Puppeteer's own launcher does, from its cache and the build it pins,
 * exactly as it does for the worker, and its "Could not find Chrome" refusal is recognised by the
 * sync's own predicate (`isChromeNotInstalled`, DECISIONS #145). The launch is the worker's:
 * headless, with `WORKER_BROWSER_ARGS` (over a pipe, so Chrome exits with this process), and the
 * Puppeteer the scraper library loads, resolved from its folder in this checkout.
 */
import { realpathSync } from 'node:fs';
import Module from 'node:module';
import { isAbsolute, join, relative } from 'node:path';
import {
  CHROME_INSTALL_COMMAND,
  isChromeNotInstalled,
  WORKER_BROWSER_ARGS,
} from '../sync/sync-events.js';
import type { CheckResult } from './doctor.js';
import { cleanTerminalText } from './probe.js';

/** How long Chrome may take to start: Puppeteer's own default, named. */
export const CHROME_LAUNCH_TIMEOUT_MS = 30_000;

/** How long the doctor waits for Chrome to close before it gives up on it. */
export const CHROME_CLOSE_TIMEOUT_MS = 10_000;

/** No Puppeteer in this checkout's `node_modules` (only one above it, or none at all). */
export class PuppeteerNotInstalledError extends Error {
  constructor() {
    super('puppeteer is not installed in this checkout');
    this.name = 'PuppeteerNotInstalledError';
  }
}

interface LaunchOptions {
  headless: boolean;
  args: string[];
  timeout: number;
  signal: AbortSignal;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object';

function isLauncher(value: unknown): value is { launch(options: LaunchOptions): Promise<unknown> } {
  return isRecord(value) && typeof value.launch === 'function';
}

function isClosable(value: unknown): value is { close(): Promise<unknown> } {
  return isRecord(value) && typeof value.close === 'function';
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // silent-ok: the path is only shown, and it is right without its links resolved.
    return path;
  }
}

/**
 * The Puppeteer module `israeli-bank-scrapers` loads, resolved from that package's folder under
 * `rootDir`. A resolution that lands outside `rootDir` (a parent checkout's `node_modules`, as a
 * worktree without its own install would find) is not this checkout's, and counts as missing.
 */
export function loadPuppeteer(rootDir: string): unknown {
  // Use the runtime module object. Webpack rewrites a named createRequire call with a
  // dynamic path to undefined, which would make Setup report Puppeteer missing on every install.
  const fromScrapers = Module.createRequire(
    join(rootDir, 'node_modules', 'israeli-bank-scrapers', 'package.json')
  );
  let resolved: string;
  try {
    resolved = fromScrapers.resolve('puppeteer');
  } catch {
    throw new PuppeteerNotInstalledError();
  }
  const inside = relative(realpathOr(rootDir), resolved);
  if (inside.startsWith('..') || isAbsolute(inside)) throw new PuppeteerNotInstalledError();
  const loaded: unknown = fromScrapers('puppeteer');
  return loaded;
}

function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Start the pinned Chrome the way the worker does, then close it. Rejects with why it did not.
 * A Chrome that misses a limit is killed: the web server, unlike the doctor, runs on afterwards.
 * Over a pipe Puppeteer applies no `timeout` of its own, so the limit on the start is held here.
 */
export async function launchPinnedChrome(
  rootDir: string,
  load: (rootDir: string) => unknown = loadPuppeteer,
  { launchMs = CHROME_LAUNCH_TIMEOUT_MS, closeMs = CHROME_CLOSE_TIMEOUT_MS } = {}
): Promise<void> {
  const puppeteer = load(rootDir);
  if (!isLauncher(puppeteer)) throw new Error('the installed puppeteer has no launch function');
  const kill = new AbortController();
  try {
    const browser = await bounded(
      puppeteer.launch({
        headless: true,
        args: [...WORKER_BROWSER_ARGS],
        timeout: launchMs,
        signal: kill.signal,
      }),
      launchMs,
      `Chrome did not start within ${launchMs / 1000} s`
    );
    if (!isClosable(browser)) throw new Error('the launched browser has no close function');
    await bounded(browser.close(), closeMs, `Chrome did not close within ${closeMs / 1000} s`);
  } catch (error) {
    kill.abort();
    throw error;
  }
}

/** The text of a rejection, by shape: Puppeteer's errors come from Node's own realm. */
function messageOf(error: unknown): string {
  return isRecord(error) && typeof error.message === 'string' ? error.message : String(error);
}

/** Launch and close it; ok, not installed, no Puppeteer, or installed and broken. */
export async function checkChrome(launch: () => Promise<void>): Promise<CheckResult> {
  try {
    await launch();
  } catch (error) {
    // silent-ok: every path is a line of the report with the problem and its fix.
    if (error instanceof PuppeteerNotInstalledError) {
      return {
        status: 'problem',
        detail: 'Puppeteer is not installed in this checkout.',
        fix: 'run npm install',
      };
    }
    const message = messageOf(error);
    if (isChromeNotInstalled(message)) {
      return {
        status: 'problem',
        detail: 'the Chrome build Puppeteer pins is not installed, so no bank sign-in can run.',
        fix: `run ${CHROME_INSTALL_COMMAND}`,
      };
    }
    const [firstLine = ''] = message.split('\n');
    return {
      status: 'problem',
      detail: `the Chrome build Puppeteer pins is installed but did not start (${cleanTerminalText(firstLine.trim())}).`,
      fix:
        "remove that build from Puppeteer's cache (the chrome folder under ~/.cache/puppeteer, " +
        `or under PUPPETEER_CACHE_DIR when it is set) and run ${CHROME_INSTALL_COMMAND} again; ` +
        'docs/patches/israeli-bank-scrapers-enddate.md (step 5) describes a broken install',
    };
  }
  return {
    status: 'ok',
    detail: 'the Chrome build Puppeteer pins is installed, and it starts and closes (headless).',
  };
}
