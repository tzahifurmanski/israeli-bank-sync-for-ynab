/**
 * Filesystem scanning helpers for `scripts/app.ts` (the `npm run app`
 * single-command launcher)'s build-freshness check — extracted so the walk
 * (and its symlink-cycle-avoidance reasoning) is unit-tested against real
 * temp directories rather than only exercised as glue inside the script.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

export const SKIP_DIR_NAMES = new Set(['node_modules', '.next']);

/** Recursively find the newest mtime under `path` (a file or a directory). Missing paths contribute 0. */
export function newestMtimeMs(path: string): number {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return 0; // silent-ok: doesn't exist — contributes nothing
  }
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;
  return newestMtimeInDir(path);
}

/**
 * Walk a directory known to exist, trusting `Dirent` types from `readdirSync`
 * instead of re-`statSync`-ing every entry to find out what it is. Crucially,
 * `dirent.isDirectory()` reflects the directory entry itself and does NOT
 * follow symlinks — so a symlinked directory is never recursed into (no
 * cycles), it's just stat-ed once for its own mtime like any other file.
 */
export function newestMtimeInDir(dirPath: string): number {
  let newest = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const entryPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeInDir(entryPath));
    } else {
      try {
        newest = Math.max(newest, statSync(entryPath).mtimeMs);
      } catch {
        // silent-ok: vanished between readdir and stat — ignore
      }
    }
  }
  return newest;
}

export function buildIdMtimeMs(webDir: string): number | null {
  const buildIdPath = join(webDir, '.next', 'BUILD_ID');
  if (!existsSync(buildIdPath)) return null;
  try {
    return statSync(buildIdPath).mtimeMs;
  } catch {
    // silent-ok: no build time means a build is due, which the caller says.
    return null;
  }
}

/**
 * Whether any `.js` file under `dir` contains `needle`: how the demo launcher tells a web build
 * with demo support from one without (`DEMO_BUILD_SENTINEL`, DECISIONS #129). A missing `dir`
 * contains nothing. Symlinked directories are not followed, as in `newestMtimeInDir`.
 */
export function treeContains(dir: string, needle: string): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // silent-ok: a folder that is not there holds nothing, and the caller then builds.
    return false;
  }
  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (treeContains(entryPath, needle)) return true;
    } else if (entry.name.endsWith('.js')) {
      try {
        if (readFileSync(entryPath, 'utf8').includes(needle)) return true;
      } catch {
        // silent-ok: vanished between readdir and read — ignore
      }
    }
  }
  return false;
}
