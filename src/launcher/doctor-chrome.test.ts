import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WORKER_BROWSER_ARGS } from '../sync/sync-cli-core.js';
import {
  CHROME_CLOSE_TIMEOUT_MS,
  CHROME_LAUNCH_TIMEOUT_MS,
  PuppeteerNotInstalledError,
  checkChrome,
  launchPinnedChrome,
  loadPuppeteer,
} from './doctor-chrome.js';

const ROOT = process.cwd();

// Puppeteer reads its cache directory once, when it is first loaded, so the empty cache is set
// for the whole file before any test loads it: no test here may find, or start, a Chrome this
// machine has installed.
const saved = {
  cache: process.env['PUPPETEER_CACHE_DIR'],
  executable: process.env['PUPPETEER_EXECUTABLE_PATH'],
};
let emptyCache = '';
beforeAll(() => {
  emptyCache = mkdtempSync(join(tmpdir(), 'ibs-doctor-no-chrome-'));
  process.env['PUPPETEER_CACHE_DIR'] = emptyCache;
  delete process.env['PUPPETEER_EXECUTABLE_PATH'];
});
afterAll(() => {
  for (const [name, value] of [
    ['PUPPETEER_CACHE_DIR', saved.cache],
    ['PUPPETEER_EXECUTABLE_PATH', saved.executable],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(emptyCache, { recursive: true, force: true });
});

describe('checkChrome', () => {
  it('ok when the pinned Chrome starts and closes', async () => {
    expect(await checkChrome(async () => undefined)).toEqual({
      status: 'ok',
      detail: 'the Chrome build Puppeteer pins is installed, and it starts and closes (headless).',
    });
  });

  it("not installed: a problem naming decision 145's one install command", async () => {
    const result = await checkChrome(() =>
      Promise.reject(new Error('Could not find Chrome (ver. 148.0.7778.97). This can occur…'))
    );
    expect(result).toEqual({
      status: 'problem',
      detail: 'the Chrome build Puppeteer pins is not installed, so no bank sign-in can run.',
      fix: 'run npx puppeteer browsers install chrome',
    });
  });

  it('installed but it does not start: a problem with the first line of why', async () => {
    const result = await checkChrome(() =>
      Promise.reject(
        new Error('Protocol error (Target.setDiscoverTargets): Target closed\n    at …stack')
      )
    );
    expect(result.status).toBe('problem');
    expect(result.detail).toBe(
      'the Chrome build Puppeteer pins is installed but did not start (Protocol error ' +
        '(Target.setDiscoverTargets): Target closed).'
    );
    expect(result.fix).toBe(
      "remove that build from Puppeteer's cache (the chrome folder under ~/.cache/puppeteer, or " +
        'under PUPPETEER_CACHE_DIR when it is set) and run npx puppeteer browsers install chrome ' +
        'again; docs/patches/israeli-bank-scrapers-enddate.md (step 5) describes a broken install'
    );
  });

  it('no Puppeteer in this checkout: a problem, fixed by npm install', async () => {
    expect(await checkChrome(() => Promise.reject(new PuppeteerNotInstalledError()))).toEqual({
      status: 'problem',
      detail: 'Puppeteer is not installed in this checkout.',
      fix: 'run npm install',
    });
  });

  it('the reason is cleaned of control bytes before it is printed', async () => {
    const result = await checkChrome(() => Promise.reject(new Error('odd\u001b[0m')));
    expect(result.detail).toBe(
      'the Chrome build Puppeteer pins is installed but did not start (odd[0m).'
    );
  });

  it('a rejection without a text message is named as it prints', async () => {
    const odd = Object.assign(new Error('x'), { name: 'Odd', message: 42 });
    const result = await checkChrome(() => Promise.reject(odd));
    expect(result.detail).toBe(
      'the Chrome build Puppeteer pins is installed but did not start (Odd: 42).'
    );
  });
});

describe('launchPinnedChrome', () => {
  it("launches the worker's way (headless, over a pipe), bounded, then closes", async () => {
    const calls: unknown[] = [];
    let closed = false;
    await launchPinnedChrome(ROOT, () => ({
      launch: (options: unknown) => {
        calls.push(options);
        return Promise.resolve({
          close: () => {
            closed = true;
            return Promise.resolve();
          },
        });
      },
    }));
    expect(calls).toEqual([
      {
        headless: true,
        args: [...WORKER_BROWSER_ARGS],
        timeout: CHROME_LAUNCH_TIMEOUT_MS,
        signal: expect.any(AbortSignal),
      },
    ]);
    expect(WORKER_BROWSER_ARGS).toContain('--remote-debugging-pipe');
    expect(closed).toBe(true);
  });

  it('refuses a module that is not Puppeteer, and a browser it cannot close', async () => {
    await expect(launchPinnedChrome(ROOT, () => ({}))).rejects.toThrow(
      'the installed puppeteer has no launch function'
    );
    await expect(
      launchPinnedChrome(ROOT, () => ({ launch: () => Promise.resolve({}) }))
    ).rejects.toThrow('the launched browser has no close function');
  });

  it('a close that never answers is given up on at its bound, and Chrome is stopped', async () => {
    const began = performance.now();
    let signal: AbortSignal | undefined;
    await expect(
      launchPinnedChrome(
        ROOT,
        () => ({
          launch: (options: { signal?: AbortSignal }) => {
            signal = options.signal;
            return Promise.resolve({ close: () => new Promise(() => undefined) });
          },
        }),
        { closeMs: 50 }
      )
    ).rejects.toThrow('Chrome did not close within 0.05 s');
    expect(signal?.aborted).toBe(true);
    expect(performance.now() - began).toBeLessThan(2000);
    expect(CHROME_CLOSE_TIMEOUT_MS).toBe(10_000);
  });

  // The real Puppeteer with a program that starts and never speaks: over a pipe its own `timeout`
  // does not apply, so without the signal this waits for three minutes and leaves the program.
  it('a Chrome that starts and then hangs is given up on at the bound, and stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ibs-doctor-hung-chrome-'));
    const pidFile = join(dir, 'pid');
    const hung = join(dir, 'chrome');
    writeFileSync(hung, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`, { mode: 0o755 });
    const puppeteer = loadPuppeteer(ROOT) as { launch(options: object): Promise<unknown> };
    try {
      await expect(
        launchPinnedChrome(
          ROOT,
          () => ({
            launch: (options: object) => puppeteer.launch({ ...options, executablePath: hung }),
          }),
          { launchMs: 1000 }
        )
      ).rejects.toThrow('Chrome did not start within 1 s');
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const alive = (): boolean => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 100 && alive(); i++) await sleep(20);
      expect(alive()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('loadPuppeteer', () => {
  it("loads the copy the scraper library loads, from this checkout's node_modules", () => {
    const loaded = loadPuppeteer(ROOT);
    expect(typeof (loaded as { launch?: unknown }).launch).toBe('function');
  });

  it('a checkout without the scraper library has no Puppeteer, even with one above it', () => {
    const empty = mkdtempSync(join(ROOT, 'node_modules', '.ibs-doctor-empty-'));
    try {
      expect(() => loadPuppeteer(empty)).toThrow(PuppeteerNotInstalledError);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
    // A root that does not exist (its real path cannot be read) is judged by the path as given.
    expect(() => loadPuppeteer(join(ROOT, 'node_modules', '.ibs-doctor-gone'))).toThrow(
      PuppeteerNotInstalledError
    );
  });

  it('a checkout with no Puppeteer anywhere above it has none', () => {
    const lonely = mkdtempSync(join(tmpdir(), 'ibs-doctor-lonely-'));
    try {
      expect(() => loadPuppeteer(lonely)).toThrow(PuppeteerNotInstalledError);
    } finally {
      rmSync(lonely, { recursive: true, force: true });
    }
  });
});

// The real launcher's refusal, provoked as decision 145's test provokes it: an empty cache
// directory (set above, for the whole file), so Puppeteer throws before it starts anything. A
// reworded upstream message turns this red instead of reaching the "did not start" answer.
describe('the real Puppeteer, with no Chrome in its cache', () => {
  it('is the not-installed problem with the install command', async () => {
    const result = await checkChrome(() => launchPinnedChrome(ROOT));
    expect(result).toEqual({
      status: 'problem',
      detail: 'the Chrome build Puppeteer pins is not installed, so no bank sign-in can run.',
      fix: 'run npx puppeteer browsers install chrome',
    });
  });
});
