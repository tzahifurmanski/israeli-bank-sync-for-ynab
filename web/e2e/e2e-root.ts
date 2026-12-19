/**
 * The e2e suite's OWN project root.
 *
 * Both Playwright web servers boot with `YNAB_SYNC_PROJECT_ROOT` pointing here
 * (web/playwright.config.ts), so `config/accounts.json`, `data/sessions/*` and
 * `data/sync-decisions.json` all live under a throwaway directory instead of the
 * checkout's own `config/` and `data/` — which on the owner's machine are the LIVE app's
 * files. Every spec and fixture reaches those files ONLY through this module
 * (`src/ci/e2e-root-guard.test.ts` fails on any other path into the checkout).
 *
 * The path is deterministic, so the Playwright main process, every worker (the config is
 * re-evaluated in each) and both web servers agree on it without passing state around. It
 * sits under the OS temp dir, keyed by a hash of this checkout's path so two checkouts never
 * share one. `globalSetup` recreates it empty at the start of a run; nothing removes it at
 * the end (a failed run stays inspectable, and the next run wipes it).
 *
 * What the servers need to boot: `getProjectRoot()` accepts a directory only if it holds a
 * `package.json` AND `config/accounts.example.json` (web/src/lib/project-root.ts). Those two
 * stub markers are all that is seeded. Nothing under the root is read for CODE: the worker
 * spawn (`node_modules/tsx`'s loader, `scripts/sync-cli.ts`) is the one consumer that would look
 * for code there, and no e2e spec lets it run (every `/api/sync` call is stubbed or 503'd).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** This checkout (web/e2e -> ../../), hashed into the root's name. */
const CHECKOUT = path.resolve(__dirname, '..', '..');

export const E2E_ROOT = path.join(
  os.tmpdir(),
  `ibs-e2e-${createHash('sha1').update(CHECKOUT).digest('hex').slice(0, 12)}`
);

export const CONFIG_DIR = path.join(E2E_ROOT, 'config');
export const DATA_DIR = path.join(E2E_ROOT, 'data');
export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
export const ACCOUNTS_FILE = path.join(CONFIG_DIR, 'accounts.json');
export const DECISIONS_FILE = path.join(DATA_DIR, 'sync-decisions.json');
/** YNAB's third-party notice, acknowledged (DECISIONS #158; `web/src/lib/ynab-acknowledgement.ts`). */
export const ACKNOWLEDGEMENT_FILE = path.join(DATA_DIR, 'ynab-acknowledgement.json');

/**
 * Where the demo project's launcher (`scripts/demo.ts --root-parent`, DECISIONS #129) creates
 * its temporary project root. The launcher makes, checks and removes that root itself; the demo
 * spec never reads it. Deterministic like `E2E_ROOT`, and beside it under the OS temp dir.
 */
export const E2E_DEMO_PARENT = path.join(
  os.tmpdir(),
  `ibs-e2e-demo-${createHash('sha1').update(CHECKOUT).digest('hex').slice(0, 12)}`
);

/** Make sure the demo parent directory exists (the config calls it, like `ensureE2eRoot`). */
export function ensureE2eDemoParent(): void {
  mkdirSync(E2E_DEMO_PARENT, { recursive: true });
}

/** Path of one session file under the e2e root. */
export function sessionFile(id: string): string {
  return path.join(SESSIONS_DIR, `${id}.json`);
}

/**
 * Make sure the root exists with the two markers `getProjectRoot()` requires, without
 * touching anything else. Idempotent and synchronous: `playwright.config.ts` calls it while
 * it is evaluated, because Playwright starts the web servers BEFORE `globalSetup` and a
 * server answering its readiness probe needs a resolvable root.
 */
export function ensureE2eRoot(): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(path.join(E2E_ROOT, 'package.json'), '{}\n', 'utf8');
  writeFileSync(path.join(CONFIG_DIR, 'accounts.example.json'), '{}\n', 'utf8');
}

/**
 * Remove and recreate the whole root, seeding only the two markers the servers need.
 * `globalSetup` calls this once per run, before any spec.
 */
export async function createE2eRoot(): Promise<void> {
  await rm(E2E_ROOT, { recursive: true, force: true });
  ensureE2eRoot();
}

/** Remove the record of YNAB's notice being acknowledged, so the app asks again. */
export async function clearYnabAcknowledgement(): Promise<void> {
  await rm(ACKNOWLEDGEMENT_FILE, { force: true });
}

/** Whether the record of YNAB's notice being acknowledged exists under the e2e root. */
export async function ynabAcknowledgementExists(): Promise<boolean> {
  try {
    await readFile(ACKNOWLEDGEMENT_FILE, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Write `config/accounts.json` under the e2e root. */
export async function seedAccounts(config: unknown): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(ACCOUNTS_FILE, JSON.stringify(config, null, 2), 'utf8');
}

/**
 * Write one live config file under the e2e root (`config/<kind>.json`) as raw TEXT: a spec that
 * shows the app's handling of a BROKEN file (DECISIONS #122) needs to write what no
 * `JSON.stringify` produces.
 */
export async function seedConfigText(
  kind: 'accounts' | 'provider-rules' | 'category-rules' | 'payee-aliases',
  text: string
): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(path.join(CONFIG_DIR, `${kind}.json`), text, 'utf8');
}

/** Remove one live config file under the e2e root (absent is the CI baseline). */
export async function clearConfig(
  kind: 'accounts' | 'provider-rules' | 'category-rules' | 'payee-aliases'
): Promise<void> {
  await rm(path.join(CONFIG_DIR, `${kind}.json`), { force: true });
}

/** Remove the seeded `config/accounts.json` (a missing file is the CI baseline). */
export async function clearAccounts(): Promise<void> {
  await rm(ACCOUNTS_FILE, { force: true });
}

/** Write one session file (`<id>.json`) under the e2e root. */
export async function seedSession(id: string, session: unknown): Promise<void> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(sessionFile(id), JSON.stringify(session, null, 2), 'utf8');
}

/** Read one session file back, parsed. */
export async function readSession(id: string): Promise<unknown> {
  return JSON.parse(await readFile(sessionFile(id), 'utf8')) as unknown;
}

/** Remove one session file. */
export async function removeSession(id: string): Promise<void> {
  await rm(sessionFile(id), { force: true });
}

/** Read the decisions ledger, parsed; `null` when no ledger was written. */
export async function readLedger(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(DECISIONS_FILE, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * Empty the decisions ledger AND its `backups/` set-aside, so the next test starts with no
 * ledger at all. Safe because the whole file belongs to this suite.
 */
export async function clearLedger(): Promise<void> {
  await rm(DECISIONS_FILE, { force: true });
  await rm(path.join(DATA_DIR, 'backups'), { recursive: true, force: true });
}
