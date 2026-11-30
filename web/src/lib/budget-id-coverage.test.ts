/**
 * Meta-test: the YNAB budget id has ONE reader.
 *
 * `getBudgetId()` (budget-id.ts) is the only place that may spell the literal `'last-used'`
 * in web/src. A route or lib that hardcodes it reads or writes a different budget than the
 * sync worker once `YNAB_BUDGET_ID` is set. Textual rule, same shape as
 * route-error-coverage.test.ts. Exempt: test files and the scenario harness (a simulated YNAB
 * that is itself keyed by the default budget, never read from the environment).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LITERAL = /['"`]last-used['"`]/;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry)) files.push(full);
  }
  return files;
}

function isExempt(rel: string): boolean {
  return (
    rel === 'lib/budget-id.ts' ||
    /\.test\.tsx?$/.test(rel) ||
    rel.startsWith('scenarios/harness/') ||
    rel.startsWith('test-support/')
  );
}

describe('the budget id literal lives only in budget-id.ts', () => {
  const files = sourceFiles(SRC_DIR);

  it('found source files (sanity-check the walk itself)', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('no non-test file under web/src spells the literal last-used', () => {
    const offenders = files
      .map((file) => relative(SRC_DIR, file))
      .filter((rel) => !isExempt(rel))
      .filter((rel) => LITERAL.test(readFileSync(join(SRC_DIR, rel), 'utf-8')));
    expect(
      offenders,
      `${offenders.join(', ')} hardcode the budget id — call getBudgetId() from @/lib/budget-id`
    ).toEqual([]);
  });
});
