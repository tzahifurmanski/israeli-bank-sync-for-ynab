import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * A plain `npm install` downloads no Chrome (DECISIONS #145). Puppeteer's postinstall runs in the
 * package's own directory and finds the project's `.puppeteerrc.cjs` by walking up from there, so
 * the file at the root is the whole mechanism, for every npm version. These tests keep it in place:
 *
 *   1. The file exists, says `skipDownload: true`, and sets nothing that would change where a
 *      launch finds Chrome (a cache directory, an executable path, a browser version).
 *   2. Puppeteer's own `getConfiguration()`, run the way the postinstall runs it (from the
 *      installed package's directory, with no `PUPPETEER_SKIP_DOWNLOAD` in the environment), reads
 *      `skipDownload: true` from that file and leaves the cache directory alone.
 *   3. The README names the one command that installs the pinned build, and the app's message for
 *      a missing Chrome names the same command.
 *
 * Run via `npm run test:sync -- src/ci/puppeteer-install.test.ts`.
 */

const ROOT = process.cwd();
const INSTALL_COMMAND = 'npx puppeteer browsers install chrome';
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const loadConfig = (): Record<string, unknown> =>
  createRequire(path.join(ROOT, 'package.json'))('./.puppeteerrc.cjs') as Record<string, unknown>;

describe('the project Puppeteer configuration', () => {
  it('skips the browser download and changes nothing else', () => {
    expect(fs.existsSync(path.join(ROOT, '.puppeteerrc.cjs'))).toBe(true);
    expect(loadConfig()).toEqual({ skipDownload: true });
  });

  it('is read by the postinstall from the installed package directory', () => {
    const packageDir = path.dirname(
      createRequire(path.join(ROOT, 'package.json')).resolve('puppeteer/package.json')
    );
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-pptr-cache-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, PUPPETEER_CACHE_DIR: cacheDir };
      for (const name of [
        'PUPPETEER_SKIP_DOWNLOAD',
        'PUPPETEER_EXECUTABLE_PATH',
        'PUPPETEER_CHROME_SKIP_DOWNLOAD',
      ]) {
        delete env[name];
      }
      const script =
        "import('./lib/esm/puppeteer/getConfiguration.js').then((m) => {" +
        'const c = m.getConfiguration();' +
        'console.log(JSON.stringify({ skip: c.skipDownload, cache: c.cacheDirectory }));' +
        '});';
      const printed = execFileSync(process.execPath, ['-e', script], {
        cwd: packageDir,
        env,
        encoding: 'utf8',
      });
      expect(JSON.parse(printed.trim())).toEqual({ skip: true, cache: cacheDir });
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe('the Chrome install command', () => {
  it('is in the README, and the sync screen names the same one', async () => {
    expect(read('README.md')).toContain(`\`${INSTALL_COMMAND}\``);
    const { CHROME_NOT_INSTALLED_MESSAGE } = await import('../sync/sync-events.js');
    expect(CHROME_NOT_INSTALLED_MESSAGE).toContain(`\`${INSTALL_COMMAND}\``);
  });

  it('is never the no-argument form, which the configuration skips', () => {
    expect(read('README.md')).not.toMatch(/npx puppeteer browsers install\s*(`|$)/m);
  });
});
