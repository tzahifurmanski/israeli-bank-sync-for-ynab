import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareLockfiles,
  missingPatches,
  nodeIsBelow,
  patchIsApplied,
  readInstallState,
  readNodeRequirement,
} from './install-state.js';

/**
 * What `npm run app` checks before it builds (DECISIONS #140). The lockfile fixtures are entries
 * copied from what npm 11 wrote in this repository after `npm ci` (measured 2026-11-29):
 * `node_modules/.package-lock.json` has the same shape as `package-lock.json`, the same fields on
 * every package it lists, no root (`""`) entry, and none of the optional packages for another
 * platform. Nothing else was missing from it, and it listed nothing the lockfile did not.
 *
 * Which entries a platform may skip (measured on the same lockfile, macOS): every one of the 132
 * entries that names an `os`, `cpu` or `libc` is `optional: true` (alone, or with `dev`, or with
 * `dev` and `peer`), and so are the 10 wasm helpers skipped with them. The 11 `devOptional`
 * entries and the 10 `peer` entries without `optional` name no platform and were all installed.
 * Since only a platform-bound package can differ between platforms, `optional === true` is the
 * whole rule; the real-file test below keeps that true of the lockfile on every CI platform.
 */
const LOCK = {
  name: 'israeli-bank-sync-for-ynab',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: 'israeli-bank-sync-for-ynab',
      version: '1.0.0',
      workspaces: ['mcp-servers/*', 'web'],
    },
    web: { name: '@israeli-bank-sync-for-ynab/web', version: '1.0.0', license: 'AGPL-3.0-only' },
    'node_modules/@israeli-bank-sync-for-ynab/web': { resolved: 'web', link: true },
    'node_modules/tsx': {
      version: '4.23.15',
      resolved: 'https://registry.npmjs.org/tsx/-/tsx-4.23.15.tgz',
      integrity:
        'sha512-Yiex1Ovn8z2xPpOWckIiysV1SSyRMY9BkLF++q0yKiDxCqRhosKfMg3janKkiLBwZ5c/YryloKwGZcrEmtwxKw==',
      license: 'MIT',
    },
    'node_modules/@puppeteer/browsers/node_modules/semver': {
      version: '7.8.6',
      resolved: 'https://registry.npmjs.org/semver/-/semver-7.8.6.tgz',
      integrity:
        'sha512-9lpSSU4Mly3mrtruwLs1eLK6+gzbzqeBFwRNjIjE+9LuDpWdYctrQlQ3ej1Ilgi7gknpsTRnPoLP8DpCHqHIJw==',
      license: 'ISC',
    },
    // Optional and for another platform: npm installs it nowhere but Linux x64.
    'node_modules/@esbuild/linux-x64': {
      version: '0.28.2',
      resolved: 'https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz',
      cpu: ['x64'],
      optional: true,
      os: ['linux'],
    },
    // Optional, and for this platform: installed, so it is listed like any other package.
    'node_modules/fsevents': {
      version: '2.3.3',
      resolved: 'https://registry.npmjs.org/fsevents/-/fsevents-2.3.3.tgz',
      optional: true,
      os: ['darwin'],
    },
  },
};

/** What npm wrote into `node_modules/.package-lock.json` for `LOCK` on macOS. */
function installedFor(lock: typeof LOCK): { packages: Record<string, unknown> } {
  const packages: Record<string, unknown> = { ...lock.packages };
  delete packages[''];
  delete packages['node_modules/@esbuild/linux-x64'];
  return { ...lock, packages };
}

function withPackage(lock: typeof LOCK, key: string, entry: Record<string, unknown>): typeof LOCK {
  return { ...lock, packages: { ...lock.packages, [key]: entry } };
}

describe('compareLockfiles', () => {
  it('what npm installs for the lockfile matches it', () => {
    expect(compareLockfiles(LOCK, installedFor(LOCK))).toEqual({ kind: 'match' });
  });

  it('a package the lockfile moved to a new version is a mismatch, named', () => {
    const pulled = withPackage(LOCK, 'node_modules/tsx', {
      ...LOCK.packages['node_modules/tsx'],
      version: '4.24.0',
      resolved: 'https://registry.npmjs.org/tsx/-/tsx-4.24.0.tgz',
    });

    expect(compareLockfiles(pulled, installedFor(LOCK))).toEqual({
      kind: 'mismatch',
      count: 1,
      first: 'node_modules/tsx',
    });
  });

  it('a same-version package from another source (resolved or integrity) is a mismatch', () => {
    const moved = withPackage(LOCK, 'node_modules/tsx', {
      ...LOCK.packages['node_modules/tsx'],
      integrity: 'sha512-other',
    });

    expect(compareLockfiles(moved, installedFor(LOCK))).toMatchObject({ kind: 'mismatch' });
  });

  it('a package the lockfile added is a mismatch', () => {
    const added = withPackage(LOCK, 'node_modules/zod', { version: '4.0.0' });

    expect(compareLockfiles(added, installedFor(LOCK))).toEqual({
      kind: 'mismatch',
      count: 1,
      first: 'node_modules/zod',
    });
  });

  it('a package the lockfile dropped is a mismatch: npm install removes it', () => {
    const installed = installedFor(LOCK);
    installed.packages['node_modules/left-pad'] = { version: '1.3.0' };

    expect(compareLockfiles(LOCK, installed)).toEqual({
      kind: 'mismatch',
      count: 1,
      first: 'node_modules/left-pad',
    });
  });

  it('a workspace whose version changed, or a link that points elsewhere, is a mismatch', () => {
    const bumped = withPackage(LOCK, 'web', { ...LOCK.packages.web, version: '0.2.0' });
    const relinked = withPackage(LOCK, 'node_modules/@israeli-bank-sync-for-ynab/web', {
      resolved: 'apps/web',
      link: true,
    });

    expect(compareLockfiles(bumped, installedFor(LOCK))).toMatchObject({ kind: 'mismatch' });
    expect(compareLockfiles(relinked, installedFor(LOCK))).toMatchObject({ kind: 'mismatch' });
  });

  it('counts every difference and names the first in lockfile order', () => {
    const installed = installedFor(LOCK);
    delete installed.packages['node_modules/tsx'];
    delete installed.packages['node_modules/@puppeteer/browsers/node_modules/semver'];

    expect(compareLockfiles(LOCK, installed)).toEqual({
      kind: 'mismatch',
      count: 2,
      first: 'node_modules/tsx',
    });
  });

  it('an optional package npm skipped is never a difference, whatever the platform', () => {
    const installed = installedFor(LOCK);
    delete installed.packages['node_modules/fsevents'];

    expect(compareLockfiles(LOCK, installed)).toEqual({ kind: 'match' });
  });

  it.each([
    ['devOptional (installed on every platform: it names none)', { devOptional: true }],
    ['peer without optional (npm installs peers)', { peer: true, dev: true }],
  ])('a missing %s package is a difference', (_name, flags) => {
    const lock = withPackage(LOCK, 'node_modules/typescript', { version: '5.9.3', ...flags });

    expect(compareLockfiles(lock, installedFor(LOCK))).toEqual({
      kind: 'mismatch',
      count: 1,
      first: 'node_modules/typescript',
    });
  });

  it.each([
    ['no lockfile', undefined, installedFor(LOCK)],
    ['no installed lockfile (npm older than 7, or another installer)', LOCK, undefined],
    ['a lockfile with no packages map (lockfile version 1)', { lockfileVersion: 1 }, {}],
    ['entries that are not objects', { packages: [] }, { packages: [] }],
  ])('%s cannot be told', (_name, lock, installed) => {
    expect(compareLockfiles(lock, installed)).toEqual({ kind: 'unknown' });
  });
});

const PATCH = [
  'diff --git a/node_modules/pkg/lib/a.js b/node_modules/pkg/lib/a.js',
  'index 1111111..2222222 100644',
  '--- a/node_modules/pkg/lib/a.js',
  '+++ b/node_modules/pkg/lib/a.js',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+',
  '+++counter;',
  ' module.exports = { a, b };',
  'diff --git a/node_modules/pkg/lib/new.js b/node_modules/pkg/lib/new.js',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/node_modules/pkg/lib/new.js',
  '@@ -0,0 +1,2 @@',
  "+'use strict';",
  '+exports.added = true;',
  'diff --git a/node_modules/pkg/lib/gone.js b/node_modules/pkg/lib/gone.js',
  'deleted file mode 100644',
  '--- a/node_modules/pkg/lib/gone.js',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-module.exports = 1;',
  '',
].join('\n');

const PATCHED: Record<string, string> = {
  'node_modules/pkg/lib/a.js':
    'const a = 1;\nconst b = 3;\n\n++counter;\nmodule.exports = { a, b };\n',
  'node_modules/pkg/lib/new.js': "'use strict';\nexports.added = true;\n",
};

describe('patchIsApplied', () => {
  const reader =
    (files: Record<string, string>) =>
    (target: string): string | null =>
      files[target] ?? null;

  it('is true when every line the patch adds is in its file', () => {
    expect(patchIsApplied(PATCH, reader(PATCHED))).toBe(true);
  });

  it('is false when the package still has the old text (the patch changed after the install)', () => {
    const stale = { ...PATCHED, 'node_modules/pkg/lib/a.js': 'const a = 1;\nconst b = 2;\n' };

    expect(patchIsApplied(PATCH, reader(stale))).toBe(false);
  });

  it('is false when a file the patch creates is missing', () => {
    const { 'node_modules/pkg/lib/new.js': _new, ...rest } = PATCHED;

    expect(patchIsApplied(PATCH, reader(rest))).toBe(false);
  });

  it('reads only files inside node_modules: a target outside it is never read, and not proof', () => {
    const read: string[] = [];
    const escaping = PATCH.replaceAll('node_modules/pkg/lib/new.js', 'node_modules/../secret.js');

    expect(
      patchIsApplied(escaping, (target) => {
        read.push(target);
        return PATCHED[target] ?? '';
      })
    ).toBe(false);
    expect(read).not.toContain('node_modules/../secret.js');
  });

  it('a file with no hunks to check proves nothing either way', () => {
    expect(patchIsApplied('', reader({}))).toBe(true);
  });
});

describe('the files on disk', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-state-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (relative: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), text);
  };

  it('missingPatches names each package whose patch is not in node_modules, and its patch file', () => {
    write('patches/pkg+1.0.0.patch', PATCH);
    write(
      'patches/@scope+other+2.0.0.patch',
      PATCH.replaceAll('node_modules/pkg/', 'node_modules/@scope/other/')
    );
    write('patches/README.md', 'not a patch');
    for (const [file, text] of Object.entries(PATCHED)) {
      write(file.replace('node_modules/pkg/', 'node_modules/@scope/other/'), text);
    }
    write('node_modules/pkg/lib/a.js', 'const b = 2;\n');

    expect(missingPatches(root)).toEqual([
      { packageDir: 'node_modules/pkg', patchFile: 'patches/pkg+1.0.0.patch' },
    ]);
  });

  it('missingPatches names no package for a patch with no target inside node_modules', () => {
    write('patches/odd+1.0.0.patch', PATCH.replaceAll('node_modules/pkg/', 'elsewhere/pkg/'));

    expect(missingPatches(root)).toEqual([]);
  });

  it('missingPatches is empty when every patch is in place, or there is no patches directory', () => {
    expect(missingPatches(root)).toEqual([]);
    write('patches/pkg+1.0.0.patch', PATCH);
    for (const [file, text] of Object.entries(PATCHED)) write(file, text);

    expect(missingPatches(root)).toEqual([]);
  });

  // The two real-file checks below hold the rule to what npm and patch-package really write, on
  // each platform CI runs. Red on a machine whose node_modules is behind: run `npm install`.
  it("this repository's own patch is in place after npm ci (the check reads it as installed)", () => {
    expect(missingPatches(process.cwd())).toEqual([]);
  });

  it("this repository's lockfile matches what npm ci installed", () => {
    expect(readInstallState(process.cwd()).lockfile).toEqual({ kind: 'match' });
  });

  it("every platform-bound package in this repository's lockfile is optional (so the rule holds on any platform)", () => {
    const lock = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8')
    ) as {
      packages: Record<string, Record<string, unknown>>;
    };
    const bound = Object.entries(lock.packages).filter(
      ([key, entry]) => key !== '' && ('os' in entry || 'cpu' in entry || 'libc' in entry)
    );

    expect(bound.length).toBeGreaterThan(0);
    expect(bound.filter(([, entry]) => entry.optional !== true).map(([key]) => key)).toEqual([]);
  });

  it('readInstallState reads both lockfiles and the patches', () => {
    write('package-lock.json', JSON.stringify(LOCK));
    write('node_modules/.package-lock.json', JSON.stringify(installedFor(LOCK)));

    expect(readInstallState(root)).toEqual({ lockfile: { kind: 'match' }, unpatched: [] });

    write(
      'package-lock.json',
      JSON.stringify(withPackage(LOCK, 'node_modules/zod', { version: '4.0.0' }))
    );
    expect(readInstallState(root).lockfile).toEqual({
      kind: 'mismatch',
      count: 1,
      first: 'node_modules/zod',
    });
  });

  it('readInstallState cannot tell when a lockfile is missing or not JSON', () => {
    expect(readInstallState(root).lockfile).toEqual({ kind: 'unknown' });
    write('package-lock.json', '{ not json');
    write('node_modules/.package-lock.json', '{}');
    expect(readInstallState(root).lockfile).toEqual({ kind: 'unknown' });
  });

  it('readNodeRequirement reads engines.node and .nvmrc, each optional', () => {
    expect(readNodeRequirement(root)).toEqual({ engines: null, nvmrc: null });
    write('package.json', JSON.stringify({ engines: { node: '>=22.0.0' } }));
    write('.nvmrc', '26\n');

    expect(readNodeRequirement(root)).toEqual({ engines: '>=22.0.0', nvmrc: '26' });
  });

  it('readNodeRequirement ignores a package.json that is not JSON or has no engines', () => {
    write('package.json', '{ no');
    expect(readNodeRequirement(root).engines).toBeNull();
    write('package.json', JSON.stringify({ engines: { node: 22 } }));
    expect(readNodeRequirement(root).engines).toBeNull();
  });
});

describe('nodeIsBelow', () => {
  it.each([
    ['20.11.1', '>=22.0.0', true],
    ['v20.11.1', '>=22.0.0', true],
    ['22.0.0', '>=22.0.0', false],
    ['26.3.0', '>=22.0.0', false],
    ['22.11.0', '>=22.12', true],
    ['22.12.1', '>= 22.12.0', false],
    ['21.9.9', '>=22', true],
  ])('Node %s against %p → %p', (version, engines, below) => {
    expect(nodeIsBelow(version, engines)).toBe(below);
  });

  it.each([['^22 || ^24'], ['22.x'], ['latest'], ['']])(
    'a range other than ">=x.y.z" (%p) is never called too old: the launcher cannot judge it',
    (engines) => {
      expect(nodeIsBelow('18.0.0', engines)).toBe(false);
    }
  );

  it('a version it cannot read is never called too old', () => {
    expect(nodeIsBelow('unknown', '>=22.0.0')).toBe(false);
  });
});
