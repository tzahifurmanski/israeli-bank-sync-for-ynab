import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  assertDemoServer,
  assertFakeCredentials,
  assertReadsE2eRoot,
  DEMO_BANK_ITEMS,
} from '../../web/e2e/own-server-guard.js';
import { DEMO_LOGINS } from '../sync/demo-mode.js';

/**
 * The e2e suite owns its project root.
 *
 * Playwright's servers boot with `YNAB_SYNC_PROJECT_ROOT` = a temp directory, so the specs seed
 * `config/accounts.json`, `data/sessions/*` and the decisions ledger there and never in the
 * checkout, which on the owner's machine holds the live app's files. This suite pins the three
 * ways that can quietly stop being true:
 *   1. a spec computes its own path into `config/` or `data/` (or a backup file comes back),
 *   2. a `webServer` entry boots without the root,
 *   3. the guard that refuses a server which is not the suite's own stops working.
 *
 * What it cannot see: a spec that reaches the checkout by a path built from a variable it
 * got elsewhere. The sweep looks for the spellings the old specs used.
 *
 * Pure fs plus a loopback stub server. Repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/e2e-root-guard.test.ts`.
 */

const ROOT = process.cwd();
const E2E_DIR = path.join(ROOT, 'web', 'e2e');
/** The one module that may name the root's layout. */
const HELPER = 'e2e-root.ts';

/** `path.join(...)`/`path.resolve(...)` with a `'config'` or `'data'` segment. */
const CHECKOUT_DATA_PATH = /path\.(?:join|resolve)\([^)]*['"`](?:config|data)['"`]/;
/** `'..', '..'`: the climb from web/e2e to the repository root. */
const CLIMB_TO_CHECKOUT = /['"`]\.\.['"`]\s*,\s*['"`]\.\.['"`]/;
const BACKUP_FILE = /\.e2e-/;
const CWD = /process\.cwd\(\)/;

const VIOLATIONS: Array<[string, RegExp]> = [
  ['a `.e2e-*-bak` backup file', BACKUP_FILE],
  ['a path built into config/ or data/', CHECKOUT_DATA_PATH],
  ['a climb to the repository root', CLIMB_TO_CHECKOUT],
  ['process.cwd()', CWD],
];

function e2eFiles(): string[] {
  return fs
    .readdirSync(E2E_DIR)
    .filter((name) => name.endsWith('.ts') && name !== HELPER)
    .sort();
}

describe('no e2e file reaches the checkout outside the helper', () => {
  it('recognises each violation (the sweep below is not vacuous)', () => {
    // Built from parts so this file does not contain a spelling the sweep looks for.
    const samples = [
      ['`config/accounts.json', 'e2e-a11y-bak`'].join('.'),
      ["path.join(ROOT, '", "data', 'sessions')"].join(''),
      ["path.resolve(__dirname, '..", "', '..", "')"].join(''),
      ['process', '.cwd()'].join(''),
    ];

    expect(VIOLATIONS.map(([, pattern], i) => pattern.test(samples[i] as string))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it('every spec and helper under web/e2e goes through e2e-root.ts', () => {
    const files = e2eFiles();
    expect(files.length).toBeGreaterThanOrEqual(25);

    const found = files.flatMap((file) => {
      const text = fs.readFileSync(path.join(E2E_DIR, file), 'utf8');
      return VIOLATIONS.filter(([, pattern]) => pattern.test(text)).map(
        ([what]) => `${file}: ${what}`
      );
    });

    expect(found).toEqual([]);
  });
});

describe('web/playwright.config.ts boots every server on the e2e root', () => {
  const config = fs.readFileSync(path.join(ROOT, 'web', 'playwright.config.ts'), 'utf8');

  it('passes YNAB_SYNC_PROJECT_ROOT to every webServer entry, or (the demo) a root parent of its own', () => {
    // Everything after a `command:` up to the next one is that server's entry.
    const servers = config.split(/^\s*command:/m).slice(1);
    // The demo launcher (DECISIONS #129) makes its own temporary root, so it gets the directory
    // to make it in, from the same helper, instead of the shared e2e root.
    const isDemo = (entry: string): boolean =>
      /scripts\/demo\.ts\b/.test(entry) && /--root-parent "\$\{E2E_DEMO_PARENT\}"/.test(entry);

    expect(servers.length).toBeGreaterThanOrEqual(3);
    expect(servers.filter(isDemo)).toHaveLength(1);
    expect(
      servers.filter((entry) => !isDemo(entry) && !/YNAB_SYNC_PROJECT_ROOT: E2E_ROOT\b/.test(entry))
    ).toEqual([]);
    expect(config).toMatch(/import \{[^}]*\bE2E_ROOT\b[^}]*\} from '\.\/e2e\/e2e-root'/);
    expect(config).toMatch(/import \{[^}]*\bE2E_DEMO_PARENT\b[^}]*\} from '\.\/e2e\/e2e-root'/);
  });

  it('runs the global setup that recreates the root and refuses a foreign server', () => {
    expect(config).toContain("globalSetup: './e2e/global-setup.ts'");
    const setup = fs.readFileSync(path.join(E2E_DIR, 'global-setup.ts'), 'utf8');
    expect(setup).toContain('createE2eRoot()');
    expect(setup).toContain('assertFakeCredentials');
    expect(setup).toContain('assertReadsE2eRoot');
    expect(setup).toContain('assertDemoServer');
  });
});

describe('the foreign-server guard', () => {
  /** A loopback server answering each route with the given JSON (or a status). */
  async function withServer<T>(
    routes: Record<string, unknown>,
    body: (baseURL: string) => Promise<T>
  ): Promise<T> {
    const server = http.createServer((request, response) => {
      const known = request.url !== undefined && request.url in routes;
      response.statusCode = known ? 200 : 404;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(known ? routes[request.url as string] : {}));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      return await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const FAKE = { status: 'ready', bankItemNames: ['Fake-Item'] };

  it('accepts the fake credential bundle', async () => {
    await withServer({ '/api/credentials/status': FAKE }, (url) =>
      assertFakeCredentials(url, fetch, 0)
    );
  });

  it('refuses a ready server with real item names, naming its port', async () => {
    await withServer(
      { '/api/credentials/status': { status: 'ready', bankItemNames: ['Max', 'VisaCal'] } },
      async (url) => {
        const port = new URL(url).port;
        await expect(assertFakeCredentials(url, fetch, 0)).rejects.toThrow(
          new RegExp(`port ${port} is not an e2e server`)
        );
      }
    );
  });

  it('refuses a server that is not ready and one with extra items', async () => {
    await withServer({ '/api/credentials/status': { status: 'unloaded' } }, (url) =>
      expect(assertFakeCredentials(url, fetch, 0)).rejects.toThrow(/not an e2e server/)
    );
    await withServer(
      { '/api/credentials/status': { status: 'ready', bankItemNames: ['Fake-Item', 'Max'] } },
      (url) => expect(assertFakeCredentials(url, fetch, 0)).rejects.toThrow(/not an e2e server/)
    );
  });

  it('refuses a server with no credentials route and one that is down', async () => {
    await withServer({}, (url) =>
      expect(assertFakeCredentials(url, fetch, 0)).rejects.toThrow(/returned HTTP 404/)
    );
    const closed = await withServer({}, async (url) => url);
    await expect(assertFakeCredentials(closed, fetch, 0)).rejects.toThrow(/nothing answered/);
  });

  it('accepts a server that reports the sentinel and refuses one that does not', async () => {
    await withServer({ '/api/dashboard': { budgetName: 'sentinel-1' } }, (url) =>
      assertReadsE2eRoot(url, 'sentinel-1')
    );
    await withServer({ '/api/dashboard': { budgetName: 'My Real Budget' } }, (url) =>
      expect(assertReadsE2eRoot(url, 'sentinel-1')).rejects.toThrow(
        /does not read the e2e project root/
      )
    );
  });
});

describe('the demo-server guard (DECISIONS #129)', () => {
  async function withStatus<T>(status: unknown, body: (url: string) => Promise<T>): Promise<T> {
    const server = http.createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(status));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      return await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('knows the demo bundle’s item names', () => {
    expect(DEMO_BANK_ITEMS).toEqual(DEMO_LOGINS.map((l) => l.itemName));
  });

  it('accepts a ready demo server', async () => {
    await withStatus({ status: 'ready', demo: true, bankItemNames: DEMO_BANK_ITEMS }, (url) =>
      assertDemoServer(url, fetch, 0)
    );
  });

  it.each([
    ['the live app', { status: 'ready', bankItemNames: ['Max', 'VisaCal'] }],
    ['a plain e2e server', { status: 'ready', bankItemNames: ['Fake-Item'] }],
    ['demo flag without the demo items', { status: 'ready', demo: true, bankItemNames: ['Max'] }],
    ['demo items without the flag', { status: 'ready', bankItemNames: DEMO_BANK_ITEMS }],
    ['a server not ready', { status: 'error', demo: true }],
  ])('refuses %s', async (_label, status) => {
    await withStatus(status, (url) =>
      expect(assertDemoServer(url, fetch, 0)).rejects.toThrow(/is not a demo server/)
    );
  });
});
