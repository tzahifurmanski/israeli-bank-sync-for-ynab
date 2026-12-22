// @vitest-environment node
/**
 * Meta-test (DECISIONS #170): a page calls the app only through `apiFetch`, so every request it
 * makes carries a trace and every failure can name a reference. A bare `fetch` is an identifier
 * or a `window.`/`globalThis.` member that is called or handed on.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { SRC_DIR } from './test-support/route-files';

const GLOBALS = new Set(['window', 'globalThis', 'self', 'global']);

function bareFetches(source: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'fetch') {
      const { parent } = node;
      const isMember = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isTypeOrName =
        ts.isTypeQueryNode(parent) || (ts.isPropertyAssignment(parent) && parent.name === node);
      if (isMember ? GLOBALS.has(parent.expression.getText()) : !isTypeOrName) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return count;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      return ['test-support', 'scenarios'].includes(entry) ? [] : sources(full);
    }
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

it('no source file under web/src calls fetch itself, but the one that wraps it', () => {
  const files = sources(SRC_DIR);
  expect(files.length).toBeGreaterThan(100); // the walk found the real tree
  const offenders = files
    .filter((file) => bareFetches(readFileSync(file, 'utf-8')) > 0)
    .map((file) => relative(SRC_DIR, file));
  expect(offenders).toEqual([join('lib', 'api-fetch.ts')]);
});

it.each([
  ["await fetch('/api/x')", 1],
  ['const f = { fetcher: fetch };', 1],
  ["window.fetch('/api/x')", 1],
  ["apiFetch('/api/x'); client.fetch(); let t: typeof fetch;", 0],
  ['// fetch() in a comment\nconst text = "fetch(x)";', 0],
])('%s holds %i', (source, count) => {
  expect(bareFetches(source)).toBe(count);
});
