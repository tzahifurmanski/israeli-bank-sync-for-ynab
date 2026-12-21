import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertDemoRoot, DEMO_ROOT_MARKER, readDemoMarker } from '../sync/demo-mode.js';
import { loadAccountsConfigForTest } from './test-support/load-accounts.js';
import { loadProviderRules } from '../sync/provider-rules.js';
import { loadCategoryRules } from '../sync/category-rules-io.js';
import { loadAliasStore } from '../sync/payee-aliases.js';
import {
  assertDemoRootParent,
  createDemoRoot,
  DEMO_ROOT_PREFIX,
  removeDemoRoot,
  removeRecreatedDemoRoot,
} from './demo-root.js';
import { CONFIG_FILE_KINDS, readConfigFile } from '../sync/config-files.js';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  loadOneZeroClientCert,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { DEMO_PAYEE_ALIASES } from './demo-dataset.js';

/**
 * The demo's temporary project root (DECISIONS #129): what the launcher writes, read back
 * through the app's own loaders, the marker the server checks, and a removal that only ever
 * deletes a root it made.
 */

const CHECKOUT = process.cwd();
let parent: string;

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-root-test-'));
});

afterEach(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

describe('createDemoRoot', () => {
  it('lays out a project root the demo-mode checks accept', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    expect(path.basename(root).startsWith(DEMO_ROOT_PREFIX)).toBe(true);
    expect(path.dirname(root)).toBe(fs.realpathSync(parent));
    for (const file of [
      'package.json',
      'config/accounts.example.json',
      'config/accounts.json',
      'config/provider-rules.json',
      'config/category-rules.json',
      'config/payee-aliases.json',
      'config/onezero-client.pem',
      DEMO_ROOT_MARKER,
    ]) {
      expect(fs.existsSync(path.join(root, file))).toBe(true);
    }
    expect(fs.readdirSync(path.join(root, 'data', 'sessions'))).toEqual([]);
    expect(assertDemoRoot(root, CHECKOUT).ynabBaseUrl).toBe('http://127.0.0.1:4100');
    expect(readDemoMarker(root).kind).toBe('ynab-sync-demo-root');
  });

  it('writes config that passes the app’s schema check, with nothing passed over (DECISIONS #122)', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    for (const kind of CONFIG_FILE_KINDS) {
      expect({ kind, read: await readConfigFile(path.join(root, 'config'), kind) }).toMatchObject({
        kind,
        read: { status: 'ok', warnings: [] },
      });
    }
  });

  it('writes config the app’s own loaders read', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    const config = path.join(root, 'config');
    const accounts = loadAccountsConfigForTest(path.join(config, 'accounts.json'));
    expect(accounts.mappings.map((m) => m.provider)).toEqual([
      'oneZero',
      'visaCal',
      'visaCal',
      'max',
      'max',
      'amex',
      'visaCal',
      'amex',
    ]);
    expect(Object.keys((await loadProviderRules(config)).providers).sort()).toEqual([
      'max',
      'oneZero',
    ]);
    expect((await loadCategoryRules(config)).rules).toHaveLength(3);
    expect((await loadAliasStore(config)).aliases).toEqual(DEMO_PAYEE_ALIASES);
  });

  it('writes a certificate file the OneZero check accepts, readable by its owner only', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    const pemPath = path.join(root, 'config', 'onezero-client.pem');
    expect(fs.statSync(pemPath).mode & 0o777).toBe(0o600);
    const before = process.env[ONE_ZERO_CLIENT_PEM_ENV];
    try {
      process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
      const pair = loadOneZeroClientCert();
      expect(pair.cert).toContain('BEGIN CERTIFICATE');
      expect(pair.key).toContain('BEGIN RSA PRIVATE KEY');
    } finally {
      if (before === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
      else process.env[ONE_ZERO_CLIENT_PEM_ENV] = before;
    }
  });

  it('defaults to the OS temp directory', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
    });
    try {
      expect(path.dirname(root)).toBe(fs.realpathSync(os.tmpdir()));
    } finally {
      await removeDemoRoot(root);
    }
  });
});

describe('a root parent the demo may use', () => {
  it('refuses a parent inside the checkout before creating anything there', async () => {
    const inCheckout = fs.mkdtempSync(path.join(CHECKOUT, 'node_modules', '.demo-parent-test-'));
    try {
      await expect(
        createDemoRoot({
          checkoutRoot: CHECKOUT,
          ynabBaseUrl: 'http://127.0.0.1:4100',
          parent: inCheckout,
        })
      ).rejects.toThrow(/--root-parent .*inside the OS temp directory.*outside the checkout/);
      expect(fs.readdirSync(inCheckout)).toEqual([]);
    } finally {
      fs.rmSync(inCheckout, { recursive: true, force: true });
    }
  });

  it('refuses a parent outside the OS temp directory, and one that does not exist', () => {
    const fakeTmp = fs.mkdtempSync(path.join(parent, 'tmp-'));
    const elsewhere = fs.mkdtempSync(path.join(parent, 'elsewhere-'));
    const deps = { tmpdir: () => fakeTmp };
    expect(() => assertDemoRootParent(elsewhere, CHECKOUT, deps)).toThrow(
      /inside the OS temp directory/
    );
    expect(() => assertDemoRootParent(path.join(parent, 'missing'), CHECKOUT, deps)).toThrow(
      /does not exist/
    );
    expect(assertDemoRootParent(fakeTmp, CHECKOUT, deps)).toBe(fs.realpathSync(fakeTmp));
    const inside = fs.mkdtempSync(path.join(fakeTmp, 'in-'));
    expect(assertDemoRootParent(inside, CHECKOUT, deps)).toBe(fs.realpathSync(inside));
  });
});

describe('removeDemoRoot', () => {
  it('removes a root it made, and is fine when it is already gone', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    await removeDemoRoot(root);
    expect(fs.existsSync(root)).toBe(false);
    await expect(removeDemoRoot(root)).resolves.toBeUndefined();
  });

  it('refuses a path that is not a demo root by name, or relative', async () => {
    const other = fs.mkdtempSync(path.join(parent, 'something-else-'));
    await expect(removeDemoRoot(other)).rejects.toThrow('not a demo root');
    await expect(removeDemoRoot(`${DEMO_ROOT_PREFIX}x`)).rejects.toThrow('not a demo root');
    expect(fs.existsSync(other)).toBe(true);
  });

  it('refuses a directory named like one that carries no marker', async () => {
    const lookalike = fs.mkdtempSync(path.join(parent, DEMO_ROOT_PREFIX));
    await expect(removeDemoRoot(lookalike)).rejects.toThrow('no demo marker');
    expect(fs.existsSync(lookalike)).toBe(true);
  });
});

describe('removeRecreatedDemoRoot', () => {
  it('removes the directories a late write made again, and says when nothing came back', async () => {
    const root = await createDemoRoot({
      checkoutRoot: CHECKOUT,
      ynabBaseUrl: 'http://127.0.0.1:4100',
      parent,
    });
    await removeDemoRoot(root);
    expect(await removeRecreatedDemoRoot(root)).toBe(false);
    fs.mkdirSync(path.join(root, 'data', 'sync-timings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'sync-timings', 'late.json'), '{}');
    expect(await removeRecreatedDemoRoot(root)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('refuses a path that is not a demo root by name, or relative', async () => {
    const other = fs.mkdtempSync(path.join(parent, 'something-else-'));
    await expect(removeRecreatedDemoRoot(other)).rejects.toThrow('not a demo root');
    await expect(removeRecreatedDemoRoot(`${DEMO_ROOT_PREFIX}x`)).rejects.toThrow(
      'not a demo root'
    );
    expect(fs.existsSync(other)).toBe(true);
  });

  it('never follows a symlink in its place', async () => {
    const target = fs.mkdtempSync(path.join(parent, 'target-'));
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
    const link = path.join(parent, `${DEMO_ROOT_PREFIX}link`);
    fs.symlinkSync(target, link);
    await expect(removeRecreatedDemoRoot(link)).rejects.toThrow('not a directory');
    expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true);
  });
});
