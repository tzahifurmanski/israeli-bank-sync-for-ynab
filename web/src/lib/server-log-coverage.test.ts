/**
 * Meta-test: server code prints its diagnostics only through the log helpers (
 * DECISIONS #125).
 *
 * `logEvent` / `logWorkerLine` (`src/sync/log-file.ts`) print a line AND append its record,
 * redacted and with its control characters escaped, to `data/logs/events.jsonl`. Anything that
 * reaches the terminal another way reaches it only there, and unredacted: the two gaps that
 * decision closed.
 *
 * Read with the TypeScript compiler API (like `route-error-coverage.test.ts`), so the forms a
 * text search misses are caught too: `console.warn(…)`, `console['warn'](…)`, a destructured
 * `const { warn } = console`, `globalThis.console`, a plain `const c = console`, and
 * `process.stdout` / `process.stderr` (`.write`). Comments and strings are not code and are not
 * flagged.
 *
 * Server code here: the API routes, the boot hook, the request proxy, `web/src/lib` (minus its
 * browser-only modules), and the shared `src/sync`, `src/credentials` and `src/ynab` modules the
 * server runs. Allow-list, each with its reason:
 *   - `src/sync/log-file.ts`: the writer itself prints the line it appends.
 * The worker's protocol stdout (one JSON event per line) is written in `scripts/sync-cli.ts`,
 * which is a CLI entry point and outside this scan, as are the other `scripts/`.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { APP_DIR, SRC_DIR, WEB_DIR } from './test-support/route-files';

const REPO_DIR = resolve(WEB_DIR, '..');

/** The browser-only modules of `web/src/lib` (module map: "Runs on: browser"). */
const BROWSER_LIB = new Set([
  'api-fetch.ts',
  'browser-errors.ts',
  'import-readiness.ts',
  'sync-runner.ts',
  'utils.ts',
]);

/** Files allowed to print, with the reason in the header above. */
const ALLOWED = new Set(['src/sync/log-file.ts']);

const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self']);

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (['node_modules', 'test-support'].includes(entry)) continue;
      files.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

const propertyName = (node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : '';

/**
 * Every place `source` reaches the terminal without the log helpers: a reference to `console`
 * (bare, or as a property of a global object) or to `process.stdout` / `process.stderr`.
 */
export function directOutput(source: string): string[] {
  const sf = ts.createSourceFile('f.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'console') {
      const parent = node.parent;
      // `x.console` names a property, not the global, unless `x` is a global object.
      const isPropertyName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const onGlobal =
        isPropertyName &&
        ts.isIdentifier(parent.expression) &&
        GLOBAL_OBJECTS.has(parent.expression.text);
      // A key that is spelled `console` (`{ console: 1 }`, `{ console: c } = x`) is not the global.
      const isKey =
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node);
      if ((!isPropertyName && !isKey) || onGlobal) found.push(parent.getText(sf));
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      GLOBAL_OBJECTS.has(node.expression.text) &&
      ts.isElementAccessExpression(node) &&
      propertyName(node) === 'console'
    ) {
      found.push(node.getText(sf));
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      ['stdout', 'stderr'].includes(propertyName(node))
    ) {
      found.push(node.getText(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('the detector (directOutput)', () => {
  it.each([
    ['a call', "console.error('[x] failed', err);"],
    ['element access', "console['warn']('[x] failed');"],
    ['a destructure', 'const { warn } = console; warn("x");'],
    ['an alias', 'const c = console; c.error("x");'],
    ['through globalThis', "globalThis.console.error('x');"],
    ['through globalThis by key', "globalThis['console'].error('x');"],
    ['stderr', "process.stderr.write('x\\n');"],
    ['stdout', "process.stdout.write('x\\n');"],
    ['stdout by key', "process['stdout'].write('x\\n');"],
  ])('flags %s', (_name, source) => {
    expect(directOutput(source)).not.toEqual([]);
  });

  it.each([
    ['a comment', '// console.error is not used here\nlogEvent("server.stopped", { msg: "x" });'],
    ['a string', "const s = 'console.error(x)';"],
    ['another object’s property', 'const o = { console: 1 }; void o.console;'],
    ['the log helper', "logEvent('server.uncaught', { msg: 'x', error, code });"],
  ])('passes %s', (_name, source) => {
    expect(directOutput(source)).toEqual([]);
  });
});

describe('server diagnostics go through the log helpers', () => {
  it('no server module writes to the terminal itself, except the one writer', () => {
    const files = [
      ...sourceFiles(join(APP_DIR, 'api')),
      ...['instrumentation.ts', 'proxy.ts'].map((f) => join(SRC_DIR, f)).filter(existsSync),
      ...sourceFiles(join(SRC_DIR, 'lib')).filter(
        (f) => !BROWSER_LIB.has(relative(join(SRC_DIR, 'lib'), f))
      ),
      ...sourceFiles(join(REPO_DIR, 'src', 'sync')),
      ...sourceFiles(join(REPO_DIR, 'src', 'credentials')),
      ...sourceFiles(join(REPO_DIR, 'src', 'ynab')),
    ];
    expect(files.length).toBeGreaterThan(70); // the walk found the real tree

    const offenders = files
      .map((f) => relative(REPO_DIR, f))
      .filter((rel) => !ALLOWED.has(rel))
      .flatMap((rel) =>
        directOutput(readFileSync(join(REPO_DIR, rel), 'utf-8')).map((hit) => `${rel}: ${hit}`)
      );
    expect(offenders).toEqual([]);
  });

  it('the writer on the allow-list really is the one that prints', () => {
    const writer = readFileSync(join(REPO_DIR, 'src', 'sync', 'log-file.ts'), 'utf-8');
    expect(directOutput(writer).length).toBeGreaterThan(0);
  });
});
