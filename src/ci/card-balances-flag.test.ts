import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The check-only card-list flag (DECISIONS #161).
 *
 * `fetchCardBalances` opens one more bot-scored Isracard/Amex page, so only a balance check may
 * ask for it, and only through `scraperOptionsFor(spec)` in the worker. No app route, no script
 * and no MCP entry point may set it, and the worker must not name it anywhere else.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();
const FLAG = 'fetchCardBalances';

const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name))
      out.push(rel);
  }
  return out;
}

describe('the check-only card-list flag', () => {
  it('the worker takes it from scraperOptionsFor(spec) and names it nowhere else', () => {
    const src = read('scripts/sync-cli.ts');
    expect(src).toContain('scraperOptionsFor(spec)');
    expect(src).not.toContain(FLAG);
  });

  it('no script, web source or MCP entry point names it', () => {
    const files = [
      ...sourceFiles('scripts'),
      ...sourceFiles('web/src'),
      'mcp-servers/israeli-banks/src/index.ts',
      'mcp-servers/israeli-banks/src/tools.ts',
    ];
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.filter((f) => read(f).includes(FLAG));
    expect(offenders).toEqual([]);
  });
});
