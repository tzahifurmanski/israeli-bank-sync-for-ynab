import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { workerCommand } from '../sync/worker-command.js';

/**
 * Every package the app loads at run time is a dependency, never only a devDependency.
 *
 * An install without development packages (`npm install --omit=dev`) leaves every
 * devDependency out, so a package the running app needs must sit in `dependencies`. `tsx` was a
 * devDependency, yet `npm run app` and `npm run demo` start under `node --import tsx`, and the
 * server spawns the sync worker with tsx's loader (`workerCommand`, DECISIONS #81, #83).
 *
 * Checked here, for the runtime entry points (the launcher, the demo launcher and the worker), and
 * for `npm run doctor`, which a user runs on the same install before a first sync (DECISIONS #149):
 *   - each package their command line loads with `--import`;
 *   - each package their code imports by a bare specifier, statically or with a literal
 *     `import()`, following relative imports through this repository's own TypeScript sources.
 * A package counts as installed when the root or a workspace lists it in `dependencies`: a
 * production install installs a workspace's dependencies too. Type-only imports are erased
 * before the code runs, so they are not counted.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();

/** The npm scripts that run the app itself, as opposed to building, testing or linting it. */
const RUNTIME_NPM_SCRIPTS = ['app', 'demo'];

/**
 * The files those scripts and the server start (the launcher, the demo launcher, the worker), and
 * the doctor's script.
 */
const RUNTIME_ENTRY_FILES = [
  'scripts/app.ts',
  'scripts/demo.ts',
  'scripts/sync-cli.ts',
  'scripts/doctor.ts',
];

interface PackageJson {
  workspaces?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readPackage = (dir: string): PackageJson =>
  JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackageJson;

/** The workspace directories the root lists (`mcp-servers/*`, `web`), expanded. */
function workspaceDirs(root: PackageJson): string[] {
  return (root.workspaces ?? []).flatMap((pattern) => {
    if (!pattern.endsWith('/*')) return [path.join(ROOT, pattern)];
    const parent = path.join(ROOT, pattern.slice(0, -2));
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(parent, d.name, 'package.json')))
      .map((d) => path.join(parent, d.name));
  });
}

/** Every package a production install installs, with the manifest that lists it. */
function productionPackages(): Map<string, string> {
  const root = readPackage(ROOT);
  const found = new Map<string, string>();
  for (const name of Object.keys(root.dependencies ?? {})) found.set(name, 'package.json');
  for (const dir of workspaceDirs(root)) {
    const manifest = path.relative(ROOT, path.join(dir, 'package.json'));
    for (const name of Object.keys(readPackage(dir).dependencies ?? {})) {
      if (!found.has(name)) found.set(name, manifest);
    }
  }
  return found;
}

/** `lodash/fp` → `lodash`, `@scope/pkg/sub` → `@scope/pkg`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

const isBare = (specifier: string): boolean =>
  !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':');

/** Every `--import <package>` in a command line (a bare package, not a file). */
function importedByFlag(command: string): string[] {
  return [...command.matchAll(/--import[= ](\S+)/g)]
    .map((m) => m[1] ?? '')
    .filter(isBare)
    .map(packageName);
}

/** The package a file under some `node_modules` belongs to. */
function packageOfFile(file: string): string | undefined {
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return undefined;
  const first = parts[at + 1] ?? '';
  return first.startsWith('@') ? `${first}/${parts[at + 2] ?? ''}` : first;
}

/** The module specifiers a source file loads at run time: type-only imports and exports left out. */
function runtimeSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) found.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (!node.isTypeOnly) found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A relative import as the TypeScript file it names (`./x.js` → `./x.ts`), or undefined. */
function resolveRelative(from: string, specifier: string): string | undefined {
  const base = path.resolve(path.dirname(from), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    `${base}.ts`,
    path.join(base, 'index.ts'),
  ];
  return candidates.find((c) => c.endsWith('.ts') && fs.existsSync(c));
}

/**
 * The bare packages the entry files load at run time, each with one file that imports it, found
 * by following relative imports through this repository's TypeScript sources (never into
 * `node_modules`).
 */
function packagesLoadedFrom(entries: string[]): Map<string, string> {
  const loaded = new Map<string, string>();
  const seen = new Set<string>();
  const queue = entries.map((e) => path.join(ROOT, e));
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of runtimeSpecifiers(file)) {
      if (isBuiltin(specifier)) continue;
      if (isBare(specifier)) {
        const name = packageName(specifier);
        if (!loaded.has(name)) loaded.set(name, path.relative(ROOT, file));
        continue;
      }
      const next = resolveRelative(file, specifier);
      if (next !== undefined && !next.includes(`${path.sep}node_modules${path.sep}`)) {
        queue.push(next);
      }
    }
  }
  return loaded;
}

/** The packages in `wanted` that a production install leaves out, with where each is used. */
function notInstalled(wanted: Map<string, string>): string[] {
  const installed = productionPackages();
  return [...wanted]
    .filter(([name]) => !installed.has(name))
    .map(([name, where]) => `${name} (used by ${where})`)
    .sort();
}

describe('the packages the running app loads', () => {
  it('are found where this test looks for them', () => {
    // A walk that found nothing, or a flag pattern that matched nothing, would pass vacuously.
    const scripts = readPackage(ROOT).scripts ?? {};
    expect(RUNTIME_NPM_SCRIPTS.flatMap((s) => importedByFlag(scripts[s] ?? ''))).toEqual([
      'tsx',
      'tsx',
    ]);
    const loader = workerCommand(ROOT).args;
    expect(loader[0]).toBe('--import');
    expect(packageOfFile(fileURLToPath(loader[1] ?? ''))).toBe('tsx');
    const loaded = packagesLoadedFrom(RUNTIME_ENTRY_FILES);
    expect(loaded.get('ajv')).toBeDefined(); // the config loaders
    expect(loaded.get('israeli-bank-scrapers')).toBeDefined(); // the worker's scraper client
  });

  it('every package an npm script that runs the app loads with --import is a dependency', () => {
    const scripts = readPackage(ROOT).scripts ?? {};
    const wanted = new Map<string, string>();
    for (const script of RUNTIME_NPM_SCRIPTS) {
      for (const name of importedByFlag(scripts[script] ?? '')) {
        if (!wanted.has(name)) wanted.set(name, `npm run ${script}`);
      }
    }
    expect(notInstalled(wanted)).toEqual([]);
  });

  it('the loader the server starts the sync worker with belongs to a dependency', () => {
    const [flag, loader = ''] = workerCommand(ROOT).args;
    expect(flag).toBe('--import');
    const name = packageOfFile(fileURLToPath(loader)) ?? `(not a package: ${loader})`;
    expect(notInstalled(new Map([[name, 'workerCommand']]))).toEqual([]);
  });

  it('every package the launcher, the demo launcher, the worker and the doctor import is a dependency', () => {
    expect(notInstalled(packagesLoadedFrom(RUNTIME_ENTRY_FILES))).toEqual([]);
  });
});
