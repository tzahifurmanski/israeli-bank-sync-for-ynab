import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Licence metadata guard (DECISIONS #109, DECISIONS #139).
 *
 * The project is AGPL-3.0-only. This pins that every workspace manifest says so, that only the review
 * MCP server is publishable, that `LICENSE` is the AGPL text, and that
 * `THIRD_PARTY_NOTICES.md` names every bundled font family.
 *
 * It also pins the attribution: every manifest names the same `author` as the root (a name, never
 * an email address), the public repository (with its `directory` inside it), a `homepage` there
 * and its issue tracker as `bugs`. The root `author` is the copyright holder that the README,
 * `NOTICE` and CONTRIBUTING.md name (`community-docs.test.ts` reads it from here).
 *
 * And every licence in `package-lock.json` is one that was checked against AGPL-3.0-only
 * (`REVIEWED_LICENCES`) and is named in `THIRD_PARTY_NOTICES.md`, so a dependency under a new
 * licence fails until someone has looked at it.
 */

const ROOT = process.cwd();
const LICENSE_ID = 'AGPL-3.0-only';
const MCP_PACKAGES = ['mcp-servers/israeli-banks', 'mcp-servers/review'];
const FONTS_DIR = 'web/src/app/fonts';
/** The repository's name (DECISIONS #137); its owner is read from the root manifest. */
const REPOSITORY_NAME = 'israeli-bank-sync-for-ynab';
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;

/**
 * Every licence `package-lock.json` holds, each checked for compatibility with distributing the
 * project under AGPL-3.0-only. `notice` marks one that is not permissive (or is not a software
 * licence), which THIRD_PARTY_NOTICES.md must name in its table. A new licence goes here only
 * after that check, and onto that page.
 */
const REVIEWED_LICENCES = new Map<string, { notice: boolean }>([
  ['MIT', { notice: false }],
  ['ISC', { notice: false }],
  ['Apache-2.0', { notice: false }],
  ['BSD-2-Clause', { notice: false }],
  ['BSD-3-Clause', { notice: false }],
  ['BlueOak-1.0.0', { notice: false }],
  ['0BSD', { notice: false }],
  ['CC0-1.0', { notice: false }],
  ['Public Domain', { notice: false }],
  // The PSF licence of `argparse` (a JavaScript port of Python's), GPL-compatible.
  ['Python-2.0', { notice: false }],
  // The libvips binaries `sharp` installs for Next.js: optional, one per platform.
  ['LGPL-3.0-or-later', { notice: true }],
  // `caniuse-lite`: browser-support data, not code.
  ['CC-BY-4.0', { notice: true }],
  // `lightningcss`: development only.
  ['MPL-2.0', { notice: true }],
]);

type Manifest = {
  license?: unknown;
  private?: unknown;
  workspaces?: unknown;
  author?: unknown;
  repository?: unknown;
  homepage?: unknown;
  bugs?: unknown;
};

type LockFile = { packages?: Record<string, { license?: unknown; link?: unknown }> };

/** The licence ids in an SPDX expression: `(MIT OR CC0-1.0)` → `['MIT', 'CC0-1.0']`. */
function licenceIds(expression: string): string[] {
  return expression
    .split(/[()]|\s+(?:AND|OR|WITH)\s+/)
    .map((id) => id.trim())
    .filter(Boolean);
}

/** Each installed package's licence from the lock file, or `null` when it records none. */
function lockedLicences(lock: LockFile): { pkg: string; licence: string | null }[] {
  return Object.entries(lock.packages ?? {})
    .filter(([key, entry]) => key.includes('node_modules/') && entry.link !== true)
    .map(([key, entry]) => ({
      pkg: key,
      licence: typeof entry.license === 'string' ? entry.license : null,
    }));
}

/** The licence ids a lock file uses that were not reviewed, each with one package that uses it. */
function unreviewed(lock: LockFile): string[] {
  return [
    ...new Set(
      lockedLicences(lock).flatMap(({ pkg, licence }) =>
        licence === null
          ? [`${pkg}: no licence recorded`]
          : licenceIds(licence)
              .filter((id) => !REVIEWED_LICENCES.has(id))
              .map((id) => `${id} (${pkg})`)
      )
    ),
  ];
}

/**
 * Whether `text` names a licence id as a whole token: `GPL-3.0` is not in `LGPL-3.0-or-later`,
 * and `MPL-2.0` is not in `MPL-2.0.1`, but a sentence may end on one.
 */
function namesLicence(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`, 'i').test(text);
}

function readLock(): LockFile {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')) as LockFile;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8')) as Manifest;
}

/** The root plus every directory the root's `workspaces` globs match (`dir/*` or a plain dir). */
function workspaceDirs(): string[] {
  const root = readManifest('.');
  const globs = Array.isArray(root.workspaces) ? (root.workspaces as string[]) : [];
  const dirs = ['.'];
  for (const glob of globs) {
    if (!glob.endsWith('/*')) {
      dirs.push(glob);
      continue;
    }
    const base = glob.slice(0, -2);
    for (const entry of fs.readdirSync(path.join(ROOT, base), { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(ROOT, base, entry.name, 'package.json'))) {
        dirs.push(`${base}/${entry.name}`);
      }
    }
  }
  return dirs;
}

describe('licence metadata', () => {
  it('finds the root and every workspace', () => {
    expect(workspaceDirs()).toEqual(expect.arrayContaining(['.', 'web', ...MCP_PACKAGES]));
  });

  it.each(workspaceDirs())('%s declares the AGPL licence', (dir) => {
    expect(readManifest(dir).license).toBe(LICENSE_ID);
  });

  it('keeps the patched bank server private and makes review publishable', () => {
    expect(readManifest('mcp-servers/israeli-banks').private).toBe(true);
    expect(readManifest('mcp-servers/review').private).toBeUndefined();
  });

  it('LICENSE is the GNU AGPL text', () => {
    const text = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    const firstLine = text.split('\n').find((line) => line.trim() !== '');
    expect(firstLine?.trim()).toBe('GNU AFFERO GENERAL PUBLIC LICENSE');
    // A truncated or edited file must not pass on its title alone.
    expect(text).toContain('Version 3, 19 November 2007');
    expect(text).toContain('END OF TERMS AND CONDITIONS');
  });

  it('THIRD_PARTY_NOTICES.md names every font family directory', () => {
    const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const families = fs
      .readdirSync(path.join(ROOT, FONTS_DIR), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(families.length).toBeGreaterThan(0);
    for (const family of families) {
      expect(notices).toContain(`${FONTS_DIR}/${family}/`);
    }
  });
});

describe('attribution metadata (DECISIONS #139)', () => {
  const root = readManifest('.');
  const repositoryUrl = (root.repository as { url?: unknown } | undefined)?.url;
  /** `https://github.com/<owner>/israeli-bank-sync-for-ynab`, from the root's repository URL. */
  const base =
    typeof repositoryUrl === 'string'
      ? repositoryUrl.replace(/^git\+/, '').replace(/\.git$/, '')
      : '';

  it('the root names an author by name alone, and the public repository', () => {
    expect(typeof root.author).toBe('string');
    const author = String(root.author);
    expect(author.trim()).not.toBe('');
    // npm's `Name <email> (url)` form would publish an address; the name alone is the rule.
    expect(author).not.toMatch(EMAIL);
    expect(author).not.toMatch(/[<>()@]/);
    expect(repositoryUrl).toMatch(
      new RegExp(`^git\\+https://github\\.com/[\\w.-]+/${REPOSITORY_NAME}\\.git$`)
    );
  });

  it.each(workspaceDirs())('%s names the same author, repository, homepage and bugs', (dir) => {
    const manifest = readManifest(dir);
    expect(manifest.author).toBe(root.author);
    expect(manifest.repository).toEqual({
      type: 'git',
      url: repositoryUrl,
      ...(dir === '.' ? {} : { directory: dir }),
    });
    expect(base).not.toBe('');
    // The root README, or the workspace's own README when it has one.
    expect([`${base}#readme`, `${base}/tree/main/${dir}#readme`]).toContain(manifest.homepage);
    expect(manifest.bugs).toEqual({ url: `${base}/issues` });
  });
});

describe('dependency licences (DECISIONS #139)', () => {
  it('reads each licence id out of an SPDX expression', () => {
    expect(licenceIds('MIT')).toEqual(['MIT']);
    expect(licenceIds('(MIT OR CC0-1.0)')).toEqual(['MIT', 'CC0-1.0']);
    expect(licenceIds('Apache-2.0 AND LGPL-3.0-or-later AND MIT')).toEqual([
      'Apache-2.0',
      'LGPL-3.0-or-later',
      'MIT',
    ]);
    expect(licenceIds('GPL-2.0-only WITH Classpath-exception-2.0')).toEqual([
      'GPL-2.0-only',
      'Classpath-exception-2.0',
    ]);
  });

  it('flags a licence nobody reviewed, and a package that records none', () => {
    const lock: LockFile = {
      packages: {
        '': { license: 'AGPL-3.0-only' },
        web: { license: 'AGPL-3.0-only' },
        'node_modules/@israeli-bank-sync-for-ynab/web': { link: true },
        'node_modules/a': { license: 'MIT' },
        'node_modules/b': { license: 'GPL-2.0-only' },
        'node_modules/a/node_modules/c': { license: '(MIT OR PolyForm-Noncommercial-1.0.0)' },
        'node_modules/d': {},
      },
    };
    expect(unreviewed(lock)).toEqual([
      'GPL-2.0-only (node_modules/b)',
      'PolyForm-Noncommercial-1.0.0 (node_modules/a/node_modules/c)',
      'node_modules/d: no licence recorded',
    ]);
  });

  it('matches a licence id only as a whole token', () => {
    expect(namesLicence('| `x` | LGPL-3.0-or-later | y |', 'LGPL-3.0-or-later')).toBe(true);
    expect(namesLicence('| `x` | LGPL-3.0-or-later | y |', 'GPL-3.0-or-later')).toBe(false);
    expect(namesLicence('MIT, ISC or public domain.', 'Public Domain')).toBe(true);
    expect(namesLicence('MPL-2.0.1', 'MPL-2.0')).toBe(false);
  });

  it('package-lock.json holds only reviewed licences', () => {
    const locked = lockedLicences(readLock());
    // Vacuity guard: the lock file holds hundreds of packages.
    expect(locked.length).toBeGreaterThan(500);
    expect(unreviewed(readLock())).toEqual([]);
  });

  it('THIRD_PARTY_NOTICES.md names every licence the lock file uses', () => {
    const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const used = new Set(
      lockedLicences(readLock()).flatMap(({ licence }) => (licence ? licenceIds(licence) : []))
    );
    const tableRows = notices.split('\n').filter((line) => line.startsWith('|'));
    const missing = [...used].filter((id) => {
      const reviewed = REVIEWED_LICENCES.get(id);
      if (reviewed === undefined) return false; // reported by the test above
      // A licence that is not permissive has its own row; the others are named in the prose.
      return reviewed.notice
        ? !tableRows.some((row) => namesLicence(row, id))
        : !namesLicence(notices, id);
    });
    expect(missing).toEqual([]);
  });
});
