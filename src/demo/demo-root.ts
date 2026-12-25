/**
 * demo-root.ts — the temporary project root a demo runs in (DECISIONS #129).
 *
 * The launcher creates a fresh directory for every run (`mkdtemp` under the OS temp directory,
 * or under `--root-parent`), lays it out like a project root and writes the demo's live config
 * into it through the app's own writers, so the normal loaders read it exactly as they read the
 * owner's files (a missing file is an empty config, DECISIONS #92; nothing here is a side door):
 *
 *   package.json, config/accounts.example.json   the two markers `getProjectRoot()` requires
 *   config/accounts.json                         the eight demo accounts
 *   config/provider-rules.json                   a transfer, a card payment, a card-fee skip
 *   config/category-rules.json                   three conventions
 *   config/payee-aliases.json                    two learned aliases (through the alias store)
 *   config/onezero-client.pem                    a fresh self-signed certificate and key, so the
 *                                                server's OneZero certificate check (DECISIONS
 *                                                #119) passes as it would for a set-up user; the
 *                                                demo bank never presents it to anyone
 *   data/sessions/                               empty
 *   .ynab-sync-demo-root.json                    the marker: the accounts file's hash and the
 *                                                stand-in's address (`assertDemoRoot`)
 *
 * `removeDemoRoot` deletes only the directory `createDemoRoot` returned, and only while it still
 * carries the marker: never a path from anywhere else.
 */
import { realpathSync } from 'node:fs';
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../sync/write-json-atomic.js';
import { updateLiveAliasStore } from '../sync/payee-aliases.js';
import { makeSelfSignedClientPem } from '../../mcp-servers/israeli-banks/src/self-signed-client-pem.js';
import {
  DEMO_ROOT_MARKER,
  isInside,
  readDemoMarker,
  sha256Hex,
  type DemoRootMarker,
} from '../sync/demo-mode.js';
import {
  DEMO_ACCOUNTS,
  DEMO_BUDGET_NAME,
  DEMO_CATEGORY_RULES,
  DEMO_PAYEE_ALIASES,
  DEMO_PROVIDER_RULES,
} from './demo-dataset.js';

/** Every demo root's name starts with this. */
export const DEMO_ROOT_PREFIX = 'ynab-sync-demo-';

/** `config/accounts.json` for the demo: every synced account, cards picked by their number. */
export function demoAccountsConfig(): {
  budgetName: string;
  mappings: Array<Record<string, string>>;
} {
  return {
    budgetName: DEMO_BUDGET_NAME,
    mappings: DEMO_ACCOUNTS.flatMap((a) =>
      a.sync
        ? [
            {
              ynabAccountId: a.id,
              ynabAccountName: a.name,
              provider: a.sync.provider,
              itemName: a.sync.itemName,
              ...(a.sync.kind === 'card' ? { providerAccountNumber: a.sync.accountNumber } : {}),
              owner: a.sync.owner,
              kind: a.sync.kind,
            },
          ]
        : []
    ),
  };
}

/**
 * The real path of a directory the demo may create its root in, or a throw that says why not.
 * The same rule the server applies to the root itself (`assertDemoRoot`), checked BEFORE anything
 * is created: inside the OS temp directory (or that directory itself), and not inside the
 * checkout. Real paths are compared, so a symlink cannot step around it.
 */
export function assertDemoRootParent(
  parent: string,
  checkoutRoot: string,
  deps: { tmpdir: () => string } = { tmpdir: () => os.tmpdir() }
): string {
  const refuse = (why: string): never => {
    throw new Error(
      `--root-parent ${parent} ${why}: it must be inside the OS temp directory (${deps.tmpdir()}) and outside the checkout`
    );
  };
  let real: string;
  try {
    real = realpathSync(parent);
  } catch {
    return refuse('does not exist');
  }
  const tmp = realpathSync(deps.tmpdir());
  const checkout = realpathSync(checkoutRoot);
  if (real !== tmp && !isInside(real, tmp)) refuse('is not inside the OS temp directory');
  if (real === checkout || isInside(real, checkout)) refuse('is inside the checkout');
  return real;
}

export interface CreateDemoRootOptions {
  /** The stand-in YNAB's address, recorded in the marker. */
  ynabBaseUrl: string;
  /** Where to create it; the OS temp directory by default. */
  parent?: string;
  /** The checkout the demo runs from: the root may not be created inside it. */
  checkoutRoot: string;
}

/** Create and fill a fresh demo root; resolves with its real path. */
export async function createDemoRoot(options: CreateDemoRootOptions): Promise<string> {
  // Checked before anything is created: a refused parent gets nothing written into it.
  const parent = assertDemoRootParent(options.parent ?? os.tmpdir(), options.checkoutRoot);
  const root = await mkdtemp(path.join(parent, DEMO_ROOT_PREFIX));
  const configDir = path.join(root, 'config');
  await mkdir(configDir, { recursive: true });
  await mkdir(path.join(root, 'data', 'sessions'), { recursive: true });
  await writeJsonAtomic(path.join(root, 'package.json'), { private: true, demo: true });
  await writeJsonAtomic(path.join(configDir, 'accounts.example.json'), {});
  await writeJsonAtomic(path.join(configDir, 'accounts.json'), demoAccountsConfig());
  await writeJsonAtomic(path.join(configDir, 'provider-rules.json'), DEMO_PROVIDER_RULES);
  await writeJsonAtomic(path.join(configDir, 'category-rules.json'), DEMO_CATEGORY_RULES);
  // The alias file goes through its one store writer, like every alias the app learns.
  await updateLiveAliasStore(() => ({ aliases: { ...DEMO_PAYEE_ALIASES } }), configDir);
  // The OneZero certificate file the server checks before a job with a OneZero account. A pair
  // made here, never the user's: the launcher passes the server no YNAB_SYNC_ONEZERO_CLIENT_PEM,
  // so the check reads this file and nothing else.
  const pem = makeSelfSignedClientPem('demo client (not OneZero)');
  await writeFile(path.join(configDir, 'onezero-client.pem'), pem.cert + pem.keyPkcs1, {
    mode: 0o600,
  });
  const marker: DemoRootMarker = {
    kind: 'ynab-sync-demo-root',
    version: 1,
    accountsSha256: sha256Hex(await readFile(path.join(configDir, 'accounts.json'), 'utf8')),
    ynabBaseUrl: options.ynabBaseUrl,
  };
  await writeJsonAtomic(path.join(root, DEMO_ROOT_MARKER), marker);
  return root;
}

/**
 * Remove a root `createDemoRoot` made. Refuses (throws) a path that is not a demo root by name
 * or no longer carries the marker, rather than delete something it did not create. A root that
 * is already gone is fine.
 */
export async function removeDemoRoot(root: string): Promise<void> {
  if (!path.isAbsolute(root) || !path.basename(root).startsWith(DEMO_ROOT_PREFIX)) {
    throw new Error('refusing to remove a directory that is not a demo root');
  }
  try {
    await realpath(root);
  } catch {
    return; // silent-ok: it is already gone
  }
  readDemoMarker(root); // throws when the marker is missing: not ours to delete
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

/**
 * Remove a root again after `removeDemoRoot` removed it and a late worker's write made the
 * directories again (`writeJsonAtomic` creates the parents it writes into). Such a root has no
 * marker, so the caller vouches for it: `root` is the path it created and removed itself, never
 * a path from a worker's output. Still refused: a name that is not a demo root's, and anything
 * there that is not a plain directory (a symlink is never followed). Resolves `true` when it
 * removed something, `false` when nothing was there.
 */
export async function removeRecreatedDemoRoot(root: string): Promise<boolean> {
  if (!path.isAbsolute(root) || !path.basename(root).startsWith(DEMO_ROOT_PREFIX)) {
    throw new Error('refusing to remove a directory that is not a demo root');
  }
  let entry;
  try {
    entry = await lstat(root);
  } catch {
    return false; // silent-ok: nothing came back
  }
  if (!entry.isDirectory())
    throw new Error('refusing to remove a demo root that is not a directory');
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  return true;
}
