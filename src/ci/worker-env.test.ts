import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { workerEnv } from '../sync/worker-env.js';

/**
 * Every environment variable the sync worker reads reaches it (DECISIONS #130).
 *
 * The server spawns the worker with an allow-list (`src/sync/worker-env.ts`), not its own
 * environment. A variable the worker's code reads but the list drops would be silently unset in
 * a real sync, and CI cannot run one. So this guard parses, with the TypeScript compiler:
 *  - the worker's own code: `scripts/sync-cli.ts` (and the demo worker threads' preload,
 *    `scripts/demo-thread-guard.ts`) and every repository module they import, transitively
 *    (static imports, re-exports and dynamic `import()`), and
 *  - every non-test module of the patched `israeli-bank-scrapers` (the worker loads its index,
 *    which loads every scraper),
 * finds each read of `process.env` (`process.env.X`, `process.env['X']`, `process.env[NAME]`
 * with `NAME` a string constant, here or imported, and `const { X } = process.env`), and checks
 * that `workerEnv` carries it. A read whose name it cannot work out fails, and so does any other
 * use of `process.env` (passed on, spread) outside the reviewed list below.
 *
 * Third-party code beyond the patched library (Puppeteer, `debug`) is not parsed; its variables
 * are on the list by name (`PUPPETEER_*`, `DEBUG`), see `worker-env.ts`.
 *
 * Repo root = `process.cwd()`. Run: `npm run test:sync -- src/ci/worker-env.test.ts`.
 */

const ROOT = process.cwd();
/**
 * Where the worker's code starts: the worker itself, and the preload every worker THREAD of a
 * demo worker runs before its first line (`demoThreadPreload`, DECISIONS #129). The preload is
 * named by path, not imported, so the import graph alone would not reach it.
 */
const WORKER_ENTRIES = ['scripts/sync-cli.ts', 'scripts/demo-thread-guard.ts'];
const LIBRARY_DIR = 'node_modules/israeli-bank-scrapers/lib';

/**
 * Uses of the environment other than a read by name, reviewed one by one: the file, how many
 * there are, and why. A new one (in a new file, or one more in a listed file) fails until it is
 * added here, and one that is gone fails too, so the list stays exact. What such a use goes on to read is still derived, not listed: a read on an environment
 * object named `env` (the codebase's convention for a function given `process.env`, as
 * `isDemoMode(env = process.env)` is) counts like a read on `process.env`.
 */
const WHOLE_ENV_USES: Record<string, { count: number; why: string }> = {
  [`${LIBRARY_DIR}/scrapers/one-zero-client-cert.js`]: {
    count: 1,
    why: 'oneZeroClientPemPath(env = process.env) reads env[ONE_ZERO_CLIENT_PEM_ENV] (hunk 4)',
  },
  [`${LIBRARY_DIR}/scrapers/base-scraper-with-browser.js`]: {
    count: 1,
    why: 'verbose mode hands the worker its own environment on to Chromium ({ DEBUG, ...process.env })',
  },
  'scripts/sync-cli.ts': {
    count: 1,
    why: 'demo mode hands process.env to demoYnabBaseUrl, which reads env[DEMO_ENV] and env[DEMO_YNAB_URL_ENV] (DECISIONS #129)',
  },
  'src/sync/demo-mode.ts': {
    count: 1,
    why: 'isDemoMode(env = process.env) reads env[DEMO_ENV] (DECISIONS #129)',
  },
};

interface EnvRead {
  file: string;
  line: number;
  /** The variable's name, or null when the code names it in a way this cannot follow. */
  name: string | null;
  kind: 'read' | 'whole';
}

type ConstResolver = (file: string, name: string) => string | null;

function scriptKind(file: string): ts.ScriptKind {
  return file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
}

/** `node`'s name when it is `x.name` or `x['name']`, else null. */
function memberName(node: ts.Node): { object: ts.Expression; name: string } | null {
  if (ts.isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return { object: node.expression, name: node.argumentExpression.text };
  }
  return null;
}

/** `process`, `globalThis.process`, `global.process` (dot or bracket). */
function isProcessRef(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === 'process';
  const member = memberName(node);
  return (
    member !== null &&
    member.name === 'process' &&
    ts.isIdentifier(member.object) &&
    (member.object.text === 'globalThis' || member.object.text === 'global')
  );
}

/** The environment object: `process.env` or `process['env']`, on any of `isProcessRef`'s forms. */
function isProcessEnv(node: ts.Node): boolean {
  const member = memberName(node);
  return member !== null && member.name === 'env' && isProcessRef(member.object);
}

const PROCESS_MODULES = new Set(['process', 'node:process']);

/**
 * The environment reached under another name: `const { env: e } = process`, the `process`
 * module imported whole (`import proc from 'node:process'`, `import * as p`), its `env` imported
 * by name, or `require('node:process')`. Each is one whole-environment use.
 */
function isOtherEnvRoute(node: ts.Node): boolean {
  if (
    ts.isVariableDeclaration(node) &&
    node.initializer !== undefined &&
    ts.isObjectBindingPattern(node.name) &&
    isProcessRef(node.initializer)
  ) {
    return node.name.elements.some((element) => {
      const key = element.propertyName ?? element.name;
      return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === 'env';
    });
  }
  if (
    ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    PROCESS_MODULES.has(node.moduleSpecifier.text)
  ) {
    const clause = node.importClause;
    if (clause === undefined) return false;
    if (clause.name !== undefined) return true; // a default import is the whole module
    const bindings = clause.namedBindings;
    if (bindings === undefined) return false;
    if (ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.some((e) => (e.propertyName ?? e.name).text === 'env');
  }
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    PROCESS_MODULES.has(node.arguments[0].text)
  );
}

/** The string a constant's initializer settles on: `'X'`, `exports.A = 'X'`, `'X' as const`. */
function literalOf(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return literalOf(node.expression);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return literalOf(node.right);
  }
  return null;
}

/** Every `process.env` read in one source text. `resolve` looks up a string constant by name. */
function envReads(file: string, text: string, resolve: ConstResolver): EnvRead[] {
  const source = parse(file, text);
  const reads: EnvRead[] = [];
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const visit = (node: ts.Node): void => {
    if (isOtherEnvRoute(node)) reads.push({ file, line: lineOf(node), name: null, kind: 'whole' });
    const envObject = isProcessEnv(node) || isEnvParameter(node);
    if (envObject) {
      const parent = node.parent;
      const line = lineOf(node);
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        reads.push({ file, line, name: parent.name.text, kind: 'read' });
      } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        const arg = parent.argumentExpression;
        const name = ts.isStringLiteralLike(arg)
          ? arg.text
          : ts.isIdentifier(arg)
            ? resolve(file, arg.text)
            : null;
        reads.push({ file, line, name, kind: 'read' });
      } else if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isObjectBindingPattern(parent.name)
      ) {
        for (const element of parent.name.elements) {
          const key = element.propertyName ?? element.name;
          const name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
          reads.push({ file, line, name, kind: 'read' });
        }
      } else if (isProcessEnv(node)) {
        reads.push({ file, line, name: null, kind: 'whole' });
      }
      // A bare `env` handed on (`oneZeroClientPemPath(env, root)`) is followed where it is read.
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return reads;
}

/** An identifier `env` used as a value: the convention for an environment object handed in. */
function isEnvParameter(node: ts.Node): node is ts.Identifier {
  return ts.isIdentifier(node) && node.text === 'env';
}

/** Module specifiers a file loads: imports, re-exports, `import()` and `require()` of a literal. */
function specifiersOf(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A specifier as a repo-relative source file, or null for a package or a non-code file. */
function resolveSpecifier(fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('.')) {
    base = path.join(path.dirname(fromFile), spec);
  } else if (spec === 'israeli-bank-scrapers' || spec.startsWith('israeli-bank-scrapers/')) {
    const rest = spec.slice('israeli-bank-scrapers'.length).replace(/^\//, '');
    base = path.join('node_modules/israeli-bank-scrapers', rest === '' ? 'lib/index.js' : rest);
  } else {
    return null;
  }
  const candidates = base.endsWith('.js')
    ? [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base]
    : [`${base}.ts`, `${base}.js`, path.join(base, 'index.ts'), path.join(base, 'index.js')];
  const hit = candidates.find((c) => fs.existsSync(path.join(ROOT, c)));
  return hit === undefined || hit.endsWith('.json') ? null : path.normalize(hit);
}

const sources = new Map<string, ts.SourceFile>();
function sourceOf(file: string): ts.SourceFile {
  let source = sources.get(file);
  if (!source) {
    source = parse(file, fs.readFileSync(path.join(ROOT, file), 'utf8'));
    sources.set(file, source);
  }
  return source;
}

/** A string constant `name` in `file`, declared there or imported from another module of ours. */
const resolveConst: ConstResolver = (file, name) => {
  const source = sourceOf(file);
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return literalOf(decl.initializer);
        }
      }
    }
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const elements = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings)
          ? statement.importClause.namedBindings.elements
          : undefined
        : statement.exportClause && ts.isNamedExports(statement.exportClause)
          ? statement.exportClause.elements
          : undefined;
      const match = elements?.find((e) => e.name.text === name);
      if (match) {
        const target = resolveSpecifier(file, statement.moduleSpecifier.text);
        return target ? resolveConst(target, (match.propertyName ?? match.name).text) : null;
      }
    }
  }
  return null;
};

/** The worker's own modules: everything `scripts/sync-cli.ts` loads, transitively, in this repo. */
function workerModules(): string[] {
  const seen = new Set<string>(WORKER_ENTRIES);
  const queue = [...WORKER_ENTRIES];
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const spec of specifiersOf(sourceOf(file))) {
      const target = resolveSpecifier(file, spec);
      if (target && !target.startsWith('node_modules/') && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen].sort();
}

function libraryModules(dir = LIBRARY_DIR): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return libraryModules(relative);
    return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [relative] : [];
  });
}

function readsOf(files: string[]): EnvRead[] {
  return files.flatMap((file) =>
    envReads(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), resolveConst)
  );
}

const carried = (name: string): boolean => workerEnv({ [name]: 'x' })[name] === 'x';
const where = (r: EnvRead): string => `${r.file}:${r.line}`;

describe('the worker reads only what its environment carries', () => {
  const ownFiles = workerModules();
  const libraryFiles = libraryModules();
  const reads = readsOf([...ownFiles, ...libraryFiles]);

  it('finds the worker graph and the library (the sweep is not vacuous)', () => {
    expect(ownFiles).toContain('scripts/sync-cli.ts');
    expect(ownFiles).toContain('src/demo/demo-bank.ts'); // a dynamic import, followed
    expect(ownFiles).toContain('src/sync/demo-net-guard.ts');
    expect(ownFiles).toContain('src/sync/sync-cli-core.ts');
    expect(ownFiles).toContain('mcp-servers/israeli-banks/src/scraper-client.ts');
    expect(ownFiles.length).toBeGreaterThan(30);
    expect(libraryFiles).toContain(`${LIBRARY_DIR}/scrapers/one-zero-client-cert.js`);
    // The known reads are found, so a broken walker cannot pass by finding nothing.
    const named = reads.filter((r) => r.kind === 'read').map((r) => r.name);
    expect(named).toContain('YNAB_SYNC_TEST_YNAB_BASE_URL'); // process.env[CONST], imported
    // Read through an `env` parameter given process.env: the library's hunk 4, and demo mode.
    expect(named).toContain('YNAB_SYNC_ONEZERO_CLIENT_PEM');
    expect(named).toContain('YNAB_SYNC_DEMO');
    expect(named).toContain('YNAB_SYNC_DEMO_YNAB_URL');
  });

  it('every variable read by name is carried by workerEnv', () => {
    const named = reads.filter((r) => r.kind === 'read');
    const unknown = named.filter((r) => r.name === null).map(where);
    expect(unknown).toEqual([]); // name it with a string constant, or a literal
    const dropped = named
      .filter((r) => r.name !== null && !carried(r.name))
      .map((r) => `${r.name} (${where(r)})`);
    expect(dropped).toEqual([]);
  });

  it('every other use of the environment is a reviewed one, counted per occurrence', () => {
    const counts: Record<string, number> = {};
    for (const r of reads.filter((r) => r.kind === 'whole')) {
      counts[r.file] = (counts[r.file] ?? 0) + 1;
    }
    const reviewed = Object.fromEntries(
      Object.entries(WHOLE_ENV_USES).map(([file, { count }]) => [file, count])
    );
    expect(counts).toEqual(reviewed);
  });
});

describe('the reader itself (so the guard can go red)', () => {
  const consts: Record<string, string> = { BASE_URL_ENV: 'FROM_A_CONSTANT' };
  const read = (text: string): Array<{ name: string | null; kind: string }> =>
    envReads('x.ts', text, (_f, n) => consts[n] ?? null).map(({ name, kind }) => ({ name, kind }));

  it('sees every way to read a variable by name', () => {
    expect(
      read(`
        const a = process.env.DOT_READ;
        const b = process.env['BRACKET_READ'];
        const c = process.env[BASE_URL_ENV];
        const { DESTRUCTURED, other: RENAMED } = process.env;
      `)
    ).toEqual([
      { name: 'DOT_READ', kind: 'read' },
      { name: 'BRACKET_READ', kind: 'read' },
      { name: 'FROM_A_CONSTANT', kind: 'read' },
      { name: 'DESTRUCTURED', kind: 'read' },
      { name: 'other', kind: 'read' },
    ]);
  });

  it('reads through an environment handed in as `env`, and nothing that only looks like one', () => {
    expect(
      read(`
        function isOn(env = process.env) { return env[BASE_URL_ENV] === '1' || env.DOT_ON_ENV; }
        const { FROM_ENV } = env;
        hand(env, root);
        const x = options.env.NOT_AN_ENV_READ;
        const y = { env: 1 };
      `)
    ).toEqual([
      { name: null, kind: 'whole' },
      { name: 'FROM_A_CONSTANT', kind: 'read' },
      { name: 'DOT_ON_ENV', kind: 'read' },
      { name: 'FROM_ENV', kind: 'read' },
    ]);
  });

  it('flags a name it cannot follow, and any use of the whole environment', () => {
    expect(
      read(`
        const name = pick();
        process.env[name];
        process.env[\`\${prefix}_X\`];
        spawn('x', [], { env: process.env });
        const copy = { ...process.env };
      `)
    ).toEqual([
      { name: null, kind: 'read' },
      { name: null, kind: 'read' },
      { name: null, kind: 'whole' },
      { name: null, kind: 'whole' },
    ]);
  });

  // Other ways to reach the environment. Each is a read by name where the name can
  // be seen, and a whole-environment use (reviewed one by one) where it cannot.
  it('sees process["env"] as process.env', () => {
    expect(read(`const a = process["env"].BRACKET_PROCESS; const b = process['env'];`)).toEqual([
      { name: 'BRACKET_PROCESS', kind: 'read' },
      { name: null, kind: 'whole' },
    ]);
  });

  it('sees globalThis.process.env (and global.process.env) as process.env', () => {
    expect(
      read(
        `const a = globalThis.process.env.VIA_GLOBALTHIS; const b = global.process.env['VIA_GLOBAL']; hand(globalThis['process'].env);`
      )
    ).toEqual([
      { name: 'VIA_GLOBALTHIS', kind: 'read' },
      { name: 'VIA_GLOBAL', kind: 'read' },
      { name: null, kind: 'whole' },
    ]);
  });

  it('sees the environment destructured out of process, under any name', () => {
    expect(
      read(
        `const { env: e } = process; const { env } = globalThis.process; const { argv } = process;`
      )
    ).toEqual([
      { name: null, kind: 'whole' },
      { name: null, kind: 'whole' },
    ]);
  });

  it('sees the process module imported or required, which reaches env by another name', () => {
    expect(
      read(
        [
          `import proc from 'node:process';`,
          `import * as p2 from 'process';`,
          `import { env as e2, argv } from 'node:process';`,
          `import { argv as only, exit } from 'node:process';`,
          `const p3 = require('node:process');`,
        ].join('\n')
      )
    ).toEqual([
      { name: null, kind: 'whole' },
      { name: null, kind: 'whole' },
      { name: null, kind: 'whole' },
      { name: null, kind: 'whole' },
    ]);
  });

  it('a read the list drops is caught', () => {
    expect(carried('SOME_NEW_WORKER_KNOB')).toBe(false);
    expect(carried('YNAB_SYNC_TEST_YNAB_BASE_URL')).toBe(true);
  });
});
