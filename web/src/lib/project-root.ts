import { existsSync } from 'fs';
import path from 'path';
import { assertDemoRoot, isDemoMode } from '@sync/demo-mode';
import { PRODUCT_NAME } from '@sync/product';

/** Names the project root outright — for a server started from outside the repo tree. */
export const PROJECT_ROOT_ENV = 'YNAB_SYNC_PROJECT_ROOT';

/** A directory is the project root iff it carries BOTH (the web workspace has a package.json too). */
const MARKERS = ['package.json', path.join('config', 'accounts.example.json')] as const;

export interface ProjectRootDeps {
  cwd: () => string;
  exists: (p: string) => boolean;
  /**
   * Structural, not `NodeJS.ProcessEnv` — this project's ambient types require `NODE_ENV` on
   * `ProcessEnv`, which a plain test fixture like `{}` doesn't carry. `process.env` is still
   * assignable here.
   */
  env: Record<string, string | undefined>;
  /** Demo mode's root check (`assertDemoRoot` in `@sync/demo-mode`); a seam for tests. */
  assertDemoRoot: (root: string, codeRoot: string) => void;
}

const defaultDeps: ProjectRootDeps = {
  cwd: () => process.cwd(),
  exists: existsSync,
  env: process.env,
  assertDemoRoot: (root, codeRoot) => {
    assertDemoRoot(root, codeRoot);
  },
};

function isProjectRoot(dir: string, exists: ProjectRootDeps['exists']): boolean {
  return MARKERS.every((marker) => exists(path.join(dir, marker)));
}

/**
 * Resolve the project root: `YNAB_SYNC_PROJECT_ROOT` when set (and verified), else the
 * nearest ancestor of the cwd — the cwd included — carrying `package.json` AND
 * `config/accounts.example.json`. The dev server runs from `web/` under `npm run dev:web` /
 * `npm run app` and from the root under a plain `next dev`; `data/` and `config/` live at the
 * root either way. THROWS when nothing qualifies: the old `cwd.endsWith('/web')` guess
 * returned any other cwd unchanged, and every fs-backed module then read a config that was
 * not there and failed open ("No accounts configured", no error). Every caller is a
 * request-time function, so the throw surfaces as one logged 500, never at import.
 *
 * Shared by session-store.ts, accounts-config.ts, payee-aliases-store.ts,
 * sync-decisions-store.ts and sync-jobs.ts so the convention lives in one place. `deps` is
 * for tests only.
 */
export function getProjectRoot(deps: Partial<ProjectRootDeps> = {}): string {
  const all = { ...defaultDeps, ...deps };
  const { cwd, exists, env } = all;
  const override = env[PROJECT_ROOT_ENV]?.trim();
  let root: string;
  if (override) {
    root = path.resolve(cwd(), override);
    if (!isProjectRoot(root, exists)) {
      throw new Error(
        `${PROJECT_ROOT_ENV}="${override}" is not the ${PRODUCT_NAME} project root (no ${MARKERS.join(' + ')} there)`
      );
    }
  } else {
    root = nearestMarkedAncestor(cwd(), exists);
  }
  // Demo mode (DECISIONS #129): the data root must be the temporary root the demo launcher
  // created, never the checkout, so a demo can never read or write the real config and data.
  if (isDemoMode(env)) all.assertDemoRoot(root, nearestMarkedAncestor(cwd(), exists));
  return root;
}

/**
 * Where the CODE is: the checkout the server runs from. It is the project root, except in demo
 * mode, where the project root is a temporary data directory and the code (the worker script and
 * tsx's loader, `workerCommand`) is the checkout above the server's cwd. Never the other way
 * round: a real run keeps spawning its worker from exactly the root it always did.
 */
export function getCodeRoot(deps: Partial<ProjectRootDeps> = {}): string {
  const all = { ...defaultDeps, ...deps };
  if (!isDemoMode(all.env)) return getProjectRoot(deps);
  return nearestMarkedAncestor(all.cwd(), all.exists);
}

/** The nearest ancestor of `start` (itself included) carrying both markers; throws if none. */
function nearestMarkedAncestor(start: string, exists: ProjectRootDeps['exists']): string {
  let dir = path.resolve(start);
  for (;;) {
    if (isProjectRoot(dir, exists)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Could not find the ${PRODUCT_NAME} project root above ${start} (looked for ${MARKERS.join(' + ')}); run from the repo or set ${PROJECT_ROOT_ENV}`
      );
    }
    dir = parent;
  }
}
