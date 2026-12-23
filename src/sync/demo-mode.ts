/**
 * demo-mode.ts — the ONE switch for demo mode, and every guard that hangs off it
 * (DECISIONS #129).
 *
 * `npm run demo` (`scripts/demo.ts`) runs the real app on invented data: the real server, routes,
 * worker, matcher and review screens, with only the bank scrapers and YNAB's API replaced. The
 * launcher sets `YNAB_SYNC_DEMO=1` for the server it starts, and the server hands it on to the
 * worker in the worker's allow-listed environment, with `YNAB_SYNC_DEMO_YNAB_URL` (`workerEnv`,
 * DECISIONS #130). This module is the only reader of that variable. Every demo behaviour asks
 * `isDemoMode()`, and while it is on, this module refuses anything that could reach real data:
 *
 *   - The project root must be a directory the launcher created for this run: under the OS temp
 *     directory, never the checkout, carrying the launcher's marker file, and holding exactly the
 *     `config/accounts.json` the launcher wrote (`assertDemoRoot`).
 *   - YNAB is the launcher's loopback stand-in, and only the demo's fake token is ever sent to it
 *     (`demoYnabBaseUrl`). A real token cannot be loaded in demo mode (the credential bundle is
 *     `demoCredentialBundle`, never a 1Password read), and if one ever reached here it would be
 *     refused before any request.
 *   - `op` is never run (`src/credentials/op-exec.ts` asks `isDemoMode`), the worker never loads
 *     the scraper library (`scripts/sync-cli.ts`), and no process connects off this machine
 *     (`demo-net-guard.ts`).
 *
 * When the switch is off, none of this is reachable: `YNAB_SYNC_DEMO_YNAB_URL` is never read, and
 * the demo bundle is never installed. Only the exact value `1` turns it on.
 *
 * Server-only (reads files); the browser never imports it.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loopbackYnabBaseUrl } from './ynab-base-url.js';

/** The switch. Set by the demo launcher, only to `1`. */
export const DEMO_ENV = 'YNAB_SYNC_DEMO';

/** The stand-in YNAB the launcher started. Read only while the switch is on. */
export const DEMO_YNAB_URL_ENV = 'YNAB_SYNC_DEMO_YNAB_URL';

/** The only YNAB token demo mode ever sends, and the only one the stand-in accepts. */
export const DEMO_YNAB_TOKEN = 'ynab-sync-demo-token-not-a-real-secret';

/** The file the launcher writes into the root it creates, before anything else. */
export const DEMO_ROOT_MARKER = '.ynab-sync-demo-root.json';

/** The banner every page shows in demo mode. */
export const DEMO_BANNER_TEXT = 'Demo data — nothing here is real, nothing is sent anywhere';

/**
 * A string the web build carries only when it was built with demo support (the server's boot
 * hook logs it). The launcher refuses a build without it: an older build would ignore the switch
 * and read the real logins from 1Password.
 */
export const DEMO_BUILD_SENTINEL = 'ynab-sync-demo-mode:supported:v1';

type Env = Record<string, string | undefined>;

/** Demo mode is on only when `YNAB_SYNC_DEMO` is exactly `1`. */
export function isDemoMode(env: Env = process.env): boolean {
  return env[DEMO_ENV] === '1';
}

/** The demo's bank logins: one per 1Password-style item name, as `config/accounts.json` names them. */
export const DEMO_LOGINS = [
  { itemName: 'Demo-OneZero', provider: 'oneZero' },
  { itemName: 'Demo-VisaCal', provider: 'visaCal' },
  { itemName: 'Demo-Max-Alex', provider: 'max' },
  { itemName: 'Demo-Max-Sam', provider: 'max' },
  { itemName: 'Demo-Amex', provider: 'amex' },
] as const;

export type DemoProvider = (typeof DEMO_LOGINS)[number]['provider'];

/**
 * A OneZero long-lived `idToken` shape (a JWT whose payload says `tokenType: 'idToken'`), so the
 * server treats the demo OneZero login as reusable and never asks for a phone code. Built at run
 * time, never written out whole: nothing verifies it, and only the demo bank ever receives it.
 */
export function demoOneZeroIdToken(): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    part({ alg: 'none', typ: 'JWT' }),
    part({ tokenType: 'idToken', sub: 'demo', iat: 1_700_000_000, exp: 4_100_000_000 }),
    part('demo-signature'),
  ].join('.');
}

/** The fields one demo login carries: the same names a real item has, with invented values. */
export function demoLoginFields(provider: DemoProvider): Record<string, string> {
  if (provider === 'oneZero') {
    return {
      email: 'alex@demo.invalid',
      password: 'demo-password-not-real',
      otpLongTermToken: demoOneZeroIdToken(),
    };
  }
  if (provider === 'amex') {
    return {
      id: 'demo-id-not-real',
      card6Digits: 'demo-card-digits-not-real',
      password: 'demo-password-not-real',
    };
  }
  return { username: 'demo-username-not-real', password: 'demo-password-not-real' };
}

/** The credential bundle demo mode installs in place of what 1Password holds. A fresh object each call. */
export function demoCredentialBundle(updatedAt: string = new Date().toISOString()): {
  schemaVersion: 1;
  updatedAt: string;
  ynab: { accessToken: string };
  banks: Record<string, { provider: DemoProvider; fields: Record<string, string> }>;
} {
  return {
    schemaVersion: 1,
    updatedAt,
    ynab: { accessToken: DEMO_YNAB_TOKEN },
    banks: Object.fromEntries(
      DEMO_LOGINS.map(({ itemName, provider }) => [
        itemName,
        { provider, fields: demoLoginFields(provider) },
      ])
    ),
  };
}

// ---------------------------------------------------------------------------
// The demo project root
// ---------------------------------------------------------------------------

/** What the launcher records in the root it created. */
export interface DemoRootMarker {
  kind: 'ynab-sync-demo-root';
  version: 1;
  /** SHA-256 of the `config/accounts.json` the launcher wrote. */
  accountsSha256: string;
  /** The stand-in YNAB the launcher started, as `DEMO_YNAB_URL_ENV` names it. */
  ynabBaseUrl: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** True when `child` is strictly inside `parent` (both already resolved). */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export interface DemoRootDeps {
  realpath: (p: string) => string;
  readFile: (p: string) => string;
  tmpdir: () => string;
}

const defaultRootDeps: DemoRootDeps = {
  realpath: (p) => realpathSync(p),
  readFile: (p) => readFileSync(p, 'utf8'),
  tmpdir: () => os.tmpdir(),
};

function parseMarker(text: string): DemoRootMarker {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('demo mode: the project root marker is not JSON');
  }
  const marker = value as Partial<DemoRootMarker> | null;
  if (
    marker === null ||
    typeof marker !== 'object' ||
    marker.kind !== 'ynab-sync-demo-root' ||
    marker.version !== 1 ||
    typeof marker.accountsSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(marker.accountsSha256) ||
    typeof marker.ynabBaseUrl !== 'string'
  ) {
    throw new Error('demo mode: the project root marker is not one the demo launcher writes');
  }
  return marker as DemoRootMarker;
}

/** The launcher's marker in `root`, validated; throws when there is none or it is not one. */
export function readDemoMarker(
  root: string,
  readFile: DemoRootDeps['readFile'] = defaultRootDeps.readFile
): DemoRootMarker {
  let markerText: string;
  try {
    markerText = readFile(path.join(root, DEMO_ROOT_MARKER));
  } catch {
    throw new Error(
      'demo mode: the project root has no demo marker; only `npm run demo` makes one'
    );
  }
  return parseMarker(markerText);
}

/**
 * Refuse a demo-mode project root the launcher did not create for this run, and return its
 * marker. `root` must sit under the OS temp directory, must not be the checkout (`codeRoot`) or
 * overlap it, must carry the launcher's marker, and its `config/accounts.json` must be the one
 * the launcher wrote (by hash). Every check compares real paths, so a symlink cannot step around
 * it. Messages name the rule, never a file's content.
 */
export function assertDemoRoot(
  root: string,
  codeRoot: string,
  deps: DemoRootDeps = defaultRootDeps
): DemoRootMarker {
  const resolve = (p: string, what: string): string => {
    try {
      return deps.realpath(p);
    } catch {
      throw new Error(`demo mode: ${what} does not exist`);
    }
  };
  const realRoot = resolve(root, 'the project root');
  const realCode = resolve(codeRoot, 'the checkout');
  const realTmp = resolve(deps.tmpdir(), 'the temp directory');
  if (!isInside(realRoot, realTmp)) {
    throw new Error(
      'demo mode: the project root must be a temporary directory the demo launcher created'
    );
  }
  if (realRoot === realCode || isInside(realRoot, realCode) || isInside(realCode, realRoot)) {
    throw new Error('demo mode: the project root must not be (or overlap) the checkout');
  }
  const marker = readDemoMarker(realRoot, deps.readFile);
  let accounts: string;
  try {
    accounts = deps.readFile(path.join(realRoot, 'config', 'accounts.json'));
  } catch {
    throw new Error('demo mode: the project root has no config/accounts.json from the launcher');
  }
  if (sha256Hex(accounts) !== marker.accountsSha256) {
    throw new Error(
      'demo mode: config/accounts.json is not the one the demo launcher wrote; refusing to use it'
    );
  }
  return marker;
}

/**
 * The YNAB base URL a client uses in demo mode: the launcher's loopback stand-in, and only with
 * the demo token. Throws, before any request, when demo mode is off, when the token is not the
 * demo one (a real token must never reach the stand-in), when the variable is unset (demo mode
 * never falls back to the real API) or not loopback, or when it is not the stand-in the launcher
 * recorded in the root's marker.
 */
export function demoYnabBaseUrl(
  env: Env,
  accessToken: string,
  marker: Pick<DemoRootMarker, 'ynabBaseUrl'>
): string {
  if (!isDemoMode(env)) throw new Error('demo mode is off: there is no demo YNAB stand-in');
  if (accessToken !== DEMO_YNAB_TOKEN) {
    throw new Error('demo mode sends YNAB only the demo token; refusing any other token');
  }
  const raw = env[DEMO_YNAB_URL_ENV];
  if (raw === undefined || raw.trim() === '') {
    throw new Error(
      `${DEMO_YNAB_URL_ENV} is not set: demo mode never falls back to the real YNAB API`
    );
  }
  const url = loopbackYnabBaseUrl(raw, DEMO_YNAB_URL_ENV, 'loopback only, demo only');
  const recorded = loopbackYnabBaseUrl(
    marker.ynabBaseUrl,
    'the demo marker',
    'loopback only, demo only'
  );
  if (url !== recorded) {
    throw new Error(`${DEMO_YNAB_URL_ENV} is not the stand-in the demo launcher started`);
  }
  return url;
}
