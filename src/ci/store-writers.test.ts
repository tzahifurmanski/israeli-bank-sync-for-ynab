import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Who may touch the two single-document stores (docs/decisions/0069-*).
 *
 * `data/sync-decisions.json` and `config/payee-aliases.json` are changed only through
 * `updateDecisionStore` and `updateLiveAliasStore`, each called by exactly one web store under
 * the process-wide lock. A new caller elsewhere would write without that lock, and a module
 * that names either file could write it without the load that keeps the old copy. This suite
 * sweeps the source for both. Tests are left out: they build their own stores on temp roots.
 *
 * Pure fs, repo root = `process.cwd()`. Run via `npm run test:sync -- src/ci/store-writers.test.ts`.
 */

const ROOT = process.cwd();
const SOURCE_DIRS = [
  'src',
  'web/src',
  'scripts',
  'mcp-servers/israeli-banks/src',
  'mcp-servers/review/src',
];

/** Repo-relative paths of every non-test TypeScript file under `dir`. */
function sourceFiles(dir: string): string[] {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'test-support'
        ? []
        : sourceFiles(relative);
    }
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [relative]
      : [];
  });
}

const files = SOURCE_DIRS.flatMap(sourceFiles);
const naming = (pattern: RegExp): string[] =>
  files.filter((file) => pattern.test(fs.readFileSync(path.join(ROOT, file), 'utf8'))).sort();

describe('the ledger and the alias file have one writer each', () => {
  it('finds the source files (the sweep is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('only the two web stores (and the demo root seed) call the update functions', () => {
    expect(naming(/\bupdateDecisionStore\s*\(/)).toEqual([
      'src/sync/sync-decisions-io.ts',
      'web/src/lib/sync-decisions-store.ts',
    ]);
    // The demo launcher seeds the alias file of the temporary root it just created, before any
    // server reads or writes it (DECISIONS #129); it is not a writer of a live store.
    expect(naming(/\bupdateLiveAliasStore\s*\(/)).toEqual([
      'src/demo/demo-root.ts',
      'src/sync/payee-aliases.ts',
      'web/src/lib/payee-aliases-store.ts',
    ]);
    expect(naming(/\bupdateCategoryRulesStore\s*\(/)).toEqual([
      'src/sync/category-rules-io.ts',
      'web/src/lib/category-rules-store.ts',
    ]);
  });

  it('only the io modules name the files as strings, so nothing else can open them', () => {
    // String literals only: comments may mention the files.
    expect(naming(/['"`]sync-decisions\.json['"`]/)).toEqual(['src/sync/sync-decisions-io.ts']);
    expect(naming(/['"`]payee-aliases\.json['"`]/)).toEqual(['src/sync/payee-aliases.ts']);
    expect(naming(/['"`]category-rules\.json['"`]/)).toEqual([
      'src/demo/demo-root.ts',
      'src/sync/category-rules-io.ts',
      'web/src/scenarios/harness/scenario-root.ts',
    ]);
  });
});
