import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Bundler guard (Next 16, docs/decisions/0117-*).
 *
 * Next 16 builds and serves with Turbopack unless a command passes `--webpack`, and Turbopack
 * ignores the `webpack` function in `web/next.config.ts`: the `.js`→`.ts` aliases for the shared
 * `src/**` modules, the patch files as cache build dependencies (DECISIONS #93) and the edge
 * stub for the credentials module. Today a missing flag fails loudly on its own (measured on
 * 16.4.6: `next build` refuses to start, and `next dev` cannot resolve the shared modules' `.js`
 * imports and exits). It would stop failing the moment someone quietened those errors (an empty
 * `turbopack: {}`, a `turbopack.resolveAlias`), and the app would then build on Turbopack with
 * no patch-file cache invalidation and no edge stub, with nothing to say so. So every `next dev`
 * and `next build` must say `--webpack`. `next start` serves a finished build and takes no
 * bundler flag.
 *
 * Like `loopback-bind.test.ts`, it sweeps every script, config and workflow file instead of
 * keeping a list (today: the `dev` and `build` scripts in `web/package.json` and the two
 * Playwright servers), and the checker is a pure function with its own table of cases. It cannot
 * see a command typed by hand or one in a markdown document.
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/webpack-bundler.test.ts`.
 */

const ROOT = process.cwd();

/** Dependencies, build output, sibling checkouts, and the prose under `docs/`. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.next-realsync',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  'worktrees',
  'docs',
]);

/** Where a command can live: scripts, config and workflow files. Markdown is prose. */
const COMMAND_FILE = /\.(json|ya?ml|sh|[cm]?[jt]sx?)$/;

/** This file and the bind guard quote the commands they look for. Every server start quoted
 *  here carries `-H 127.0.0.1`, so the bind guard's own sweep passes over this file. */
const QUOTING_FILES = new Set(['src/ci/webpack-bundler.test.ts', 'src/ci/loopback-bind.test.ts']);

/**
 * Gitignored, per-machine Claude Code settings. They hold permission patterns such as
 * `Bash(npx next build:*)`, which look like commands and are not: nothing runs them. CI never
 * has these files, so scanning them fails only on a developer's machine.
 */
const LOCAL_ONLY_FILES = new Set(['.claude/settings.json', '.claude/settings.local.json']);

/** Whether the sweep reads this file. */
function isScanned(relative: string, name: string): boolean {
  return COMMAND_FILE.test(name) && !LOCAL_ONLY_FILES.has(relative) && !QUOTING_FILES.has(relative);
}

function commandFiles(dir = '.'): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : commandFiles(relative);
    return entry.isFile() && isScanned(relative, entry.name) ? [relative] : [];
  });
}

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

/**
 * A bundling command: `next dev` / `next build` in COMMAND position (the same positions
 * `loopback-bind.test.ts` recognises), then its arguments up to the end of the line, of the
 * string it sits in, or of the command. Prose (`under \`next dev\``) is not matched.
 */
const BUNDLING_COMMAND =
  /(?:^|["']|&&|\|\||[;|:=]|\bnpx|\bbunx|\bexec|\s--)\s*(?:\w+=\S+\s+)*next\s+(?:dev|build)\b([^\n"'`;|&]*)/gm;

/** The arguments of every `next dev` / `next build` in `text`. */
function bundlingCommands(text: string): string[] {
  return [...text.matchAll(BUNDLING_COMMAND)].map((match) => match[1] ?? '');
}

/** Why `args` would not bundle with webpack, or `null`. */
function bundlerProblem(args: string): string | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.some((token) => token === '--turbopack' || token === '--turbo')) {
    return 'asks for Turbopack';
  }
  return tokens.includes('--webpack') ? null : 'no --webpack (Next 16 would use Turbopack)';
}

describe('the checker (pure, fed strings)', () => {
  it.each([
    ['a plain npm dev script', '"dev": "next dev -p 3141 -H 127.0.0.1"'],
    ['a plain build script', '"build": "next build"'],
    ['an npx dev server with a port only', 'npx next dev -p 3951 -H 127.0.0.1'],
    ['an explicit Turbopack dev', 'next dev --turbopack -p 3141 -H 127.0.0.1'],
    ['both flags', 'next build --webpack --turbopack'],
    ['the old --turbo spelling', 'next dev --turbo -H 127.0.0.1'],
    ['a build after &&', "run: 'cd web && npx next build'"],
  ])('flags %s', (_why, command) => {
    const found = bundlingCommands(command);

    expect(found).toHaveLength(1);
    expect(bundlerProblem(found[0] ?? '')).not.toBeNull();
  });

  it.each([
    ['the dev script', '"dev": "next dev --webpack -p 3141 -H 127.0.0.1"'],
    ['the build script', '"build": "next build --webpack"'],
    ['a Playwright server', 'command: `npx next dev --webpack -p ${PORT} -H 127.0.0.1`'],
    ['the flag last', 'npx next dev -p 3952 -H 127.0.0.1 --webpack'],
  ])('accepts %s', (_why, command) => {
    const found = bundlingCommands(command);

    expect(found).toHaveLength(1);
    expect(bundlerProblem(found[0] ?? '')).toBeNull();
  });

  it('ignores next start, which serves a finished build', () => {
    expect(bundlingCommands('npx next start -p 3150 -H 127.0.0.1')).toEqual([]);
  });

  it.each([
    'under `next dev` the runner is simulated',
    '// `next build` refuses to run',
    'a plain `next dev` from the root',
  ])('does not mistake prose for a command: %s', (prose) => {
    expect(bundlingCommands(prose)).toEqual([]);
  });
});

describe('which files the sweep reads', () => {
  it('skips the gitignored local Claude settings, whose permission patterns are not commands', () => {
    expect(isScanned('.claude/settings.local.json', 'settings.local.json')).toBe(false);
    expect(isScanned('.claude/settings.json', 'settings.json')).toBe(false);
  });

  it('still reads any other file next to them, and every other command file', () => {
    expect(isScanned('.claude/settings.shared.json', 'settings.shared.json')).toBe(true);
    expect(isScanned('web/package.json', 'package.json')).toBe(true);
    expect(isScanned('web/playwright.config.ts', 'playwright.config.ts')).toBe(true);
  });
});

describe('every command that bundles the web app uses webpack', () => {
  it('every next dev / next build in any scanned file passes --webpack', () => {
    const found = commandFiles().flatMap((file) =>
      bundlingCommands(read(file)).map((command) => ({ file, command }))
    );

    // Four when this was written: the dev and build scripts and the two Playwright servers.
    expect(found.length).toBeGreaterThanOrEqual(4);
    expect(
      found.flatMap(({ file, command }) => {
        const problem = bundlerProblem(command);
        return problem === null ? [] : [{ file, command, problem }];
      })
    ).toEqual([]);
  });

  it('both launchers build through the web workspace build script, never a bare next build', () => {
    // `npm run app` and `npm run demo` run `npm run build --workspace=web` (`WEB_BUILD_NPM_ARGS`
    // in src/launcher/build-freshness.ts), which is the `build` script checked above.
    expect(read('src/launcher/build-freshness.ts')).toContain(
      "['run', 'build', '--workspace=web']"
    );
    for (const launcher of ['scripts/app.ts', 'scripts/demo.ts']) {
      expect(read(launcher)).toContain('WEB_BUILD_NPM_ARGS');
    }
  });

  it('the web workspace build and dev scripts are among them', () => {
    const scripts = (JSON.parse(read('web/package.json')) as { scripts: Record<string, string> })
      .scripts;

    expect(bundlerProblem(bundlingCommands(`"${scripts.dev ?? ''}"`)[0] ?? '')).toBeNull();
    expect(bundlerProblem(bundlingCommands(`"${scripts.build ?? ''}"`)[0] ?? '')).toBeNull();
  });
});
