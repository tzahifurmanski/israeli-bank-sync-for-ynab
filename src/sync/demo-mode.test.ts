import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertDemoRoot,
  DEMO_ENV,
  DEMO_LOGINS,
  DEMO_ROOT_MARKER,
  DEMO_YNAB_TOKEN,
  DEMO_YNAB_URL_ENV,
  demoCredentialBundle,
  demoLoginFields,
  demoOneZeroIdToken,
  demoYnabBaseUrl,
  isDemoMode,
  readDemoMarker,
  sha256Hex,
} from './demo-mode.js';
import { isOneZeroIdToken } from './onezero-otp.js';
import { CREDENTIAL_FIELDS } from '../../mcp-servers/israeli-banks/src/types.js';

describe('the switch', () => {
  it('is on only for exactly "1"', () => {
    expect(isDemoMode({ [DEMO_ENV]: '1' })).toBe(true);
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', 'on']) {
      expect(isDemoMode({ [DEMO_ENV]: value })).toBe(false);
    }
  });

  it('reads process.env by default', () => {
    const before = process.env[DEMO_ENV];
    try {
      delete process.env[DEMO_ENV];
      expect(isDemoMode()).toBe(false);
      process.env[DEMO_ENV] = '1';
      expect(isDemoMode()).toBe(true);
    } finally {
      if (before === undefined) delete process.env[DEMO_ENV];
      else process.env[DEMO_ENV] = before;
    }
  });
});

describe('the demo credential bundle', () => {
  it('carries the demo token and one item per demo login, with every field a real item has', () => {
    const bundle = demoCredentialBundle('2026-01-01T00:00:00.000Z');
    expect(bundle.ynab.accessToken).toBe(DEMO_YNAB_TOKEN);
    expect(bundle.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(Object.keys(bundle.banks)).toEqual(DEMO_LOGINS.map((l) => l.itemName));
    for (const { itemName, provider } of DEMO_LOGINS) {
      const entry = bundle.banks[itemName];
      expect(entry?.provider).toBe(provider);
      expect(Object.keys(entry?.fields ?? {}).sort()).toEqual(
        [...(CREDENTIAL_FIELDS[provider] ?? [])].sort()
      );
    }
  });

  it('gives OneZero a reusable idToken, built at run time, so no phone code is ever asked for', () => {
    expect(isOneZeroIdToken(demoOneZeroIdToken())).toBe(true);
    expect(demoLoginFields('oneZero').otpLongTermToken).toBe(demoOneZeroIdToken());
  });

  it('is a fresh object each call', () => {
    const a = demoCredentialBundle();
    a.banks['Demo-VisaCal']!.fields.password = 'changed';
    expect(demoCredentialBundle().banks['Demo-VisaCal']!.fields.password).not.toBe('changed');
  });
});

describe('demoYnabBaseUrl', () => {
  const marker = { ynabBaseUrl: 'http://127.0.0.1:4100' };
  const env = (url?: string): Record<string, string | undefined> => ({
    [DEMO_ENV]: '1',
    [DEMO_YNAB_URL_ENV]: url,
  });

  it('is the launcher’s loopback stand-in, with the demo token', () => {
    expect(demoYnabBaseUrl(env('http://127.0.0.1:4100'), DEMO_YNAB_TOKEN, marker)).toBe(
      'http://127.0.0.1:4100/v1'
    );
  });

  it('refuses when demo mode is off, whatever else is set', () => {
    expect(() =>
      demoYnabBaseUrl({ [DEMO_YNAB_URL_ENV]: 'http://127.0.0.1:4100' }, DEMO_YNAB_TOKEN, marker)
    ).toThrow('demo mode is off');
  });

  it('refuses any token but the demo one, before looking at the address', () => {
    expect(() =>
      demoYnabBaseUrl(env('http://127.0.0.1:4100'), 'a-real-looking-token', marker)
    ).toThrow('refusing any other token');
  });

  it('never falls back to the real API when the address is missing', () => {
    expect(() => demoYnabBaseUrl(env(undefined), DEMO_YNAB_TOKEN, marker)).toThrow(
      'never falls back to the real YNAB API'
    );
    expect(() => demoYnabBaseUrl(env('  '), DEMO_YNAB_TOKEN, marker)).toThrow('never falls back');
  });

  it.each([
    ['the real API', 'https://api.ynab.com/v1'],
    ['another host', 'http://192.0.2.10:4100'],
    ['a look-alike', 'http://127.0.0.1.evil.example:4100'],
  ])('refuses %s without echoing it', (_label, url) => {
    let message = '';
    try {
      demoYnabBaseUrl(env(url), DEMO_YNAB_TOKEN, marker);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(DEMO_YNAB_URL_ENV);
    expect(message).not.toContain(url);
  });

  it('refuses a loopback address that is not the stand-in the launcher recorded', () => {
    expect(() => demoYnabBaseUrl(env('http://127.0.0.1:4101'), DEMO_YNAB_TOKEN, marker)).toThrow(
      'is not the stand-in the demo launcher started'
    );
  });

  it('refuses a marker whose address is not loopback', () => {
    expect(() =>
      demoYnabBaseUrl(env('http://127.0.0.1:4100'), DEMO_YNAB_TOKEN, {
        ynabBaseUrl: 'https://api.ynab.com',
      })
    ).toThrow('the demo marker');
  });
});

describe('assertDemoRoot (real directories)', () => {
  let tmp: string;
  let code: string;
  let root: string;
  const accounts = '{"budgetName":"x","mappings":[]}';

  const writeMarker = (dir: string, overrides: Record<string, unknown> = {}): void => {
    fs.writeFileSync(
      path.join(dir, DEMO_ROOT_MARKER),
      JSON.stringify({
        kind: 'ynab-sync-demo-root',
        version: 1,
        accountsSha256: sha256Hex(accounts),
        ynabBaseUrl: 'http://127.0.0.1:4100',
        ...overrides,
      })
    );
  };
  const makeRoot = (dir: string): void => {
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'accounts.json'), accounts);
    writeMarker(dir);
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'demo-mode-test-')));
    code = path.join(tmp, 'checkout');
    root = path.join(tmp, 'ynab-sync-demo-root');
    fs.mkdirSync(code);
    makeRoot(root);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('accepts the launcher’s root and returns its marker', () => {
    expect(assertDemoRoot(root, code)).toEqual({
      kind: 'ynab-sync-demo-root',
      version: 1,
      accountsSha256: sha256Hex(accounts),
      ynabBaseUrl: 'http://127.0.0.1:4100',
    });
  });

  it('refuses the checkout itself, a root inside it and one around it', () => {
    makeRoot(code);
    expect(() => assertDemoRoot(code, code)).toThrow('must not be (or overlap) the checkout');
    const inside = path.join(code, 'data-root');
    makeRoot(inside);
    expect(() => assertDemoRoot(inside, code)).toThrow('overlap');
    const nestedCode = path.join(root, 'checkout');
    fs.mkdirSync(nestedCode);
    expect(() => assertDemoRoot(root, nestedCode)).toThrow('overlap');
  });

  it('refuses a symlink into the checkout (real paths are compared)', () => {
    makeRoot(code);
    const link = path.join(tmp, 'link-to-checkout');
    fs.symlinkSync(code, link);
    expect(() => assertDemoRoot(link, code)).toThrow('overlap');
  });

  it('refuses a root outside the OS temp directory', () => {
    expect(() =>
      assertDemoRoot(root, code, {
        realpath: (p) => fs.realpathSync(p),
        readFile: (p) => fs.readFileSync(p, 'utf8'),
        tmpdir: () => code,
      })
    ).toThrow('must be a temporary directory the demo launcher created');
  });

  it('refuses a root with no marker', () => {
    fs.rmSync(path.join(root, DEMO_ROOT_MARKER));
    expect(() => assertDemoRoot(root, code)).toThrow('has no demo marker');
  });

  it.each([
    ['not JSON', '{'],
    ['the wrong kind', JSON.stringify({ kind: 'other' })],
    [
      'a bad hash',
      JSON.stringify({
        kind: 'ynab-sync-demo-root',
        version: 1,
        accountsSha256: 'x',
        ynabBaseUrl: 'http://127.0.0.1:1',
      }),
    ],
  ])('refuses a marker that is %s', (_label, text) => {
    fs.writeFileSync(path.join(root, DEMO_ROOT_MARKER), text);
    expect(() => assertDemoRoot(root, code)).toThrow(/marker/);
  });

  it('refuses a live accounts file the launcher did not write', () => {
    fs.writeFileSync(path.join(root, 'config', 'accounts.json'), '{"budgetName":"real"}');
    expect(() => assertDemoRoot(root, code)).toThrow('not the one the demo launcher wrote');
  });

  it('refuses a root with no accounts file', () => {
    fs.rmSync(path.join(root, 'config', 'accounts.json'));
    expect(() => assertDemoRoot(root, code)).toThrow('has no config/accounts.json');
  });

  it('refuses a root or checkout that does not exist', () => {
    expect(() => assertDemoRoot(path.join(tmp, 'missing'), code)).toThrow(
      'the project root does not exist'
    );
    expect(() => assertDemoRoot(root, path.join(tmp, 'missing'))).toThrow(
      'the checkout does not exist'
    );
  });

  it('readDemoMarker reads the marker on its own', () => {
    expect(readDemoMarker(root).ynabBaseUrl).toBe('http://127.0.0.1:4100');
  });
});
