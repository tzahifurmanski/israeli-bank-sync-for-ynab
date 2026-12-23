/**
 * Whether the checkout's installed dependencies are the ones it asks for, read before
 * `npm run app` builds (DECISIONS #140). A pulled `package-lock.json` or patch file reaches
 * `node_modules` only through `npm install`, which the launcher never runs itself; before this
 * check the gap showed up as a failed build or a stale dependency.
 *
 * - The lockfile: `package-lock.json` against `node_modules/.package-lock.json`, the record npm
 *   writes of what it installed (same shape, measured: see the test).
 * - The patches: every line a `patches/*.patch` adds must be in its file under `node_modules`.
 *   After a patch file changes, a plain `npm install` leaves the old patch in place, so this is
 *   read from the files, never from times.
 * - Node: the running version against `engines.node`, and `.nvmrc` for the message.
 *
 * Nothing here writes, runs a process or reaches the network. Every path it reports is relative
 * to the checkout.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export type LockfileState =
  { kind: 'match' } | { kind: 'mismatch'; count: number; first: string } | { kind: 'unknown' };

export interface MissingPatch {
  /** The patched package's directory, e.g. `node_modules/israeli-bank-scrapers`. */
  packageDir: string;
  /** The patch file, e.g. `patches/israeli-bank-scrapers+6.13.3.patch`. */
  patchFile: string;
}

export interface InstallState {
  lockfile: LockfileState;
  unpatched: MissingPatch[];
}

type Entries = Record<string, Record<string, unknown>>;

/** The fields that say WHICH package is installed at a path; the rest is description. */
const IDENTITY_FIELDS = ['version', 'resolved', 'integrity', 'link'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function packageEntries(lockfile: unknown): Entries | null {
  if (!isRecord(lockfile) || !isRecord(lockfile.packages)) return null;
  const entries: Entries = {};
  for (const [key, entry] of Object.entries(lockfile.packages)) {
    if (isRecord(entry)) entries[key] = entry;
  }
  return entries;
}

/**
 * Compares what the lockfile asks for with what npm recorded installing. A difference is a
 * package at a path the other does not list, or one whose version, source, checksum or link
 * differs. The lockfile's root entry (`""`) is never installed, and an `optional` package npm
 * skipped (another platform's binary) is no difference. Anything unreadable is `unknown`: no
 * advice is better than wrong advice.
 */
export function compareLockfiles(lockfile: unknown, installed: unknown): LockfileState {
  const wanted = packageEntries(lockfile);
  const have = packageEntries(installed);
  if (wanted === null || have === null) return { kind: 'unknown' };
  const differing: string[] = [];
  for (const [key, entry] of Object.entries(wanted)) {
    if (key === '') continue;
    const got = have[key];
    if (got === undefined) {
      if (entry.optional !== true) differing.push(key);
      continue;
    }
    if (IDENTITY_FIELDS.some((field) => entry[field] !== got[field])) differing.push(key);
  }
  for (const key of Object.keys(have)) {
    if (!(key in wanted)) differing.push(key);
  }
  const [first] = differing;
  return first === undefined
    ? { kind: 'match' }
    : { kind: 'mismatch', count: differing.length, first };
}

/** A path a patch may name: inside `node_modules`, with no `..` segment. */
function isInsideNodeModules(target: string): boolean {
  return target.startsWith('node_modules/') && !target.split('/').includes('..');
}

/** `node_modules/pkg` or `node_modules/@scope/pkg` for a file under it (the innermost package). */
function packageDirOf(target: string): string {
  const at = target.lastIndexOf('node_modules/');
  const parts = target.slice(at + 'node_modules/'.length).split('/');
  const name = parts[0]?.startsWith('@') === true ? parts.slice(0, 2) : parts.slice(0, 1);
  return [target.slice(0, at + 'node_modules'.length), ...name].join('/');
}

interface PatchSection {
  target: string | null;
  added: string[];
}

/** Each file in a patch-package patch (a git diff), with the non-blank lines it adds. */
function patchSections(patchText: string): PatchSection[] {
  return patchText
    .split(/^diff --git /m)
    .slice(1)
    .map((section) => {
      const lines = section.split('\n');
      const header = lines.find((line) => line.startsWith('+++ '));
      const target = header?.startsWith('+++ b/') === true ? header.slice('+++ b/'.length) : null;
      const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
      const added =
        firstHunk === -1
          ? []
          : lines
              .slice(firstHunk)
              .filter((line) => line.startsWith('+') && line.slice(1).trim() !== '')
              .map((line) => line.slice(1));
      return { target, added };
    });
}

/**
 * Whether every non-blank line `patchText` adds is in its file, read through `readTarget`
 * (relative path → text, or null when missing). A file the patch deletes is not checked. A target
 * outside `node_modules` is never read and counts as not applied.
 */
export function patchIsApplied(
  patchText: string,
  readTarget: (target: string) => string | null
): boolean {
  return patchSections(patchText).every(({ target, added }) => {
    if (target === null) return true; // a deletion (`+++ /dev/null`)
    if (!isInsideNodeModules(target)) return false;
    const text = readTarget(target);
    return text !== null && added.every((line) => text.includes(line));
  });
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // silent-ok: this only decides whether to print advice, and npm reports a broken install.
    return null;
  }
}

function readJson(path: string): unknown {
  const text = readText(path);
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // silent-ok: as for a file that cannot be read.
    return undefined;
  }
}

/** Every package under `rootDir/node_modules` whose patch in `rootDir/patches` is not in its files. */
export function missingPatches(rootDir: string): MissingPatch[] {
  let names: string[];
  try {
    names = readdirSync(join(rootDir, 'patches')).filter((name) => name.endsWith('.patch'));
  } catch {
    // silent-ok: no patches folder, so no patch can be missing.
    return [];
  }
  const missing: MissingPatch[] = [];
  for (const name of names.sort()) {
    const patchText = readText(join(rootDir, 'patches', name)) ?? '';
    const applied = patchIsApplied(patchText, (target) => readText(join(rootDir, target)));
    if (applied) continue;
    const firstTarget = patchSections(patchText).find(
      (section) => section.target !== null && isInsideNodeModules(section.target)
    )?.target;
    if (firstTarget === null || firstTarget === undefined) continue;
    missing.push({ packageDir: packageDirOf(firstTarget), patchFile: `patches/${name}` });
  }
  return missing;
}

/** The checkout's lockfile against what is installed, and its patches against the files. */
export function readInstallState(rootDir: string): InstallState {
  return {
    lockfile: compareLockfiles(
      readJson(join(rootDir, 'package-lock.json')),
      readJson(join(rootDir, 'node_modules', '.package-lock.json'))
    ),
    unpatched: missingPatches(rootDir),
  };
}

/** `engines.node` from the root `package.json` and the version in `.nvmrc`, each when present. */
export function readNodeRequirement(rootDir: string): {
  engines: string | null;
  nvmrc: string | null;
} {
  const manifest = readJson(join(rootDir, 'package.json'));
  const engines =
    isRecord(manifest) && isRecord(manifest.engines) && typeof manifest.engines.node === 'string'
      ? manifest.engines.node
      : null;
  const nvmrc = readText(join(rootDir, '.nvmrc'))?.trim() ?? '';
  return { engines, nvmrc: nvmrc === '' ? null : nvmrc };
}

function versionParts(text: string): number[] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * Whether Node `version` is older than an `engines` range of the form `>=x[.y[.z]]`, the only form
 * this repository uses. Any other range, or a version it cannot read, is never called too old: a
 * warning the launcher cannot back is worse than none.
 */
export function nodeIsBelow(version: string, engines: string): boolean {
  const range = /^>=\s*(\S+)$/.exec(engines.trim());
  const minimum = range?.[1] === undefined ? null : versionParts(range[1]);
  const actual = versionParts(version);
  if (minimum === null || actual === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const a = actual[i] ?? 0;
    const m = minimum[i] ?? 0;
    if (a !== m) return a < m;
  }
  return false;
}
