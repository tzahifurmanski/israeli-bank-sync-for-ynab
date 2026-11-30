import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * One rule decides when a row's suggestion is trusted without a person (DECISIONS #131).
 *
 * "High confidence" drives two decisions: "Approve auto-categorized" may approve the row with no
 * one looking (`isAutoApprovable`), and the row leaves the "Needs review" tab. Both must also ask
 * whether an AI agent proposed anything on the row: a review once found an agent's payee and memo
 * riding a `payee_history`/`high` category straight through "Approve high-confidence". So the
 * comparison with `'high'` lives in exactly one function, `isTrustedSuggestion` in
 * `src/sync/agent-proposal.ts`, which consults agent ownership, and every predicate calls it.
 *
 * This suite fails on any other `confidence === 'high'` / `!== 'high'` (either order, `==` too)
 * in the source, comments removed. A `switch` that maps a confidence to a colour is display, not a
 * decision, and is not matched.
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/trusted-suggestion-rule.test.ts`.
 */

const ROOT = process.cwd();
const RULE_FILE = path.join('src', 'sync', 'agent-proposal.ts');
const ROOTS = ['src', 'web/src', 'scripts', 'mcp-servers'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'coverage', 'test-support', 'ci']);

/** A comparison of something named `confidence` with the literal `high`, in either order. */
const HIGH_COMPARISON =
  /\bconfidence\s*(?:===|!==|==|!=)\s*['"`]high['"`]|['"`]high['"`]\s*(?:===|!==|==|!=)\s*[\w.?]*confidence\b/;

function sourceFiles(dir: string): string[] {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sourceFiles(rel);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [rel] : [];
  });
}

/** Block and line comments removed (a `//` after a colon is a URL, kept). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function offenders(files: Map<string, string>): string[] {
  return [...files]
    .filter(([file]) => file !== RULE_FILE)
    .filter(([, source]) => HIGH_COMPARISON.test(stripComments(source)))
    .map(([file]) => file);
}

describe('the trusted-suggestion rule (DECISIONS #131)', () => {
  const files = new Map(
    ROOTS.flatMap(sourceFiles).map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')])
  );

  it('reads the real source, the rule file included', () => {
    expect(files.size).toBeGreaterThan(100);
    expect(files.has(RULE_FILE)).toBe(true);
    expect(HIGH_COMPARISON.test(stripComments(files.get(RULE_FILE) ?? ''))).toBe(true);
  });

  it('compares a confidence with "high" nowhere but isTrustedSuggestion', () => {
    expect(offenders(files)).toEqual([]);
  });

  it('catches a new predicate in either order, but not a comment or a display switch', () => {
    const cases = new Map([
      ['web/src/a.ts', "const ok = row.categorySuggestion?.confidence === 'high';"],
      ['web/src/b.tsx', 'if ("high" !== s.confidence) return;'],
      ['src/sync/c.ts', '// confidence === "high" is the old rule\nconst x = 1;'],
      ['src/sync/d.ts', "switch (confidence) {\n  case 'high':\n    return 'cf-high';\n}"],
    ]);
    expect(offenders(cases)).toEqual(['web/src/a.ts', 'web/src/b.tsx']);
  });
});
