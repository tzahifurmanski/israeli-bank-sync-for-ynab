/**
 * Shared by the route meta-tests (`route-guard-coverage.test.ts`, `route-error-coverage.test.ts`):
 * the real `web/src/app` tree on disk, and every `route.ts` under its `api` directory. Both walk
 * the directory, so a new route is covered the moment its file exists.
 */
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `web/src/app`, resolved from this file's location so it is cwd-independent. */
export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../app');

/** `web`, and `web/src`: the roots no second router or server action may hide under. */
export const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const SRC_DIR = join(WEB_DIR, 'src');

/** `web/src/app/api`: where every route handler lives. */
export const API_DIR = join(APP_DIR, 'api');

/** Any file name Next would treat as a route handler module, whatever its extension. */
export function isRouteHandlerFile(name: string): boolean {
  return /^route\.[cm]?[jt]sx?$/.test(name);
}

/**
 * Where a route's stages live when the route is split into modules (DECISIONS #135): today only
 * the import route's, `web/src/lib/import/`. A meta-test that reads route files for a rule a
 * stage could break reads these too, so moving code out of a route cannot hide a violation.
 */
export const ROUTE_STAGE_DIRS = [join(SRC_DIR, 'lib', 'import')];

/** Every non-test source file under the route stage directories. */
export function findRouteStageFiles(): string[] {
  return ROUTE_STAGE_DIRS.flatMap((dir) =>
    findRouteFiles(dir, (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
  );
}

/** Every file under `dir`, recursively, whose name passes `isRoute` (default: `route.ts`). */
export function findRouteFiles(
  dir: string,
  isRoute: (name: string) => boolean = (name) => name === 'route.ts'
): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...findRouteFiles(full, isRoute));
    else if (isRoute(entry)) files.push(full);
  }
  return files;
}
