/**
 * scripts/check-coverage-drift.ts: fail when a suite's coverage thresholds have fallen more than
 * 2 points behind what the suite measures. Run it after the five coverage runs:
 *
 *   npm run test:coverage && npm run coverage:drift
 *
 * It reads each suite's `coverage-summary.json` (the `json-summary` reporter) and the thresholds
 * from the suite's own config module, so the numbers live in one place. The rule and the logic
 * are in `src/ci/coverage-drift.ts`. Only the "too far ABOVE the threshold" side is checked here;
 * a measurement below a threshold is already failed by the test runner itself.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  findCoverageDrift,
  thresholdsFromJestConfig,
  thresholdsFromVitestConfig,
  type SuiteInput,
} from '../src/ci/coverage-drift.js';

const ROOT = path.resolve(import.meta.dirname, '..');

interface SuiteSource {
  suite: string;
  /** The directory the suite's runner writes `coverage/coverage-summary.json` under. */
  summaryDir: string;
  config: string;
  thresholdsOf: (config: unknown) => unknown;
}

const SUITES: readonly SuiteSource[] = [
  {
    suite: 'sync (src/)',
    summaryDir: 'src',
    config: 'src/jest.config.js',
    thresholdsOf: thresholdsFromJestConfig,
  },
  {
    suite: 'mcp israeli-banks',
    summaryDir: 'mcp-servers/israeli-banks',
    config: 'mcp-servers/israeli-banks/jest.config.js',
    thresholdsOf: thresholdsFromJestConfig,
  },
  {
    suite: 'mcp review',
    summaryDir: 'mcp-servers/review',
    config: 'mcp-servers/review/jest.config.js',
    thresholdsOf: thresholdsFromJestConfig,
  },
  {
    suite: 'mcp ynab',
    summaryDir: 'mcp-servers/ynab',
    config: 'mcp-servers/ynab/jest.config.js',
    thresholdsOf: thresholdsFromJestConfig,
  },
  {
    suite: 'web',
    summaryDir: 'web',
    config: 'web/vitest.config.ts',
    thresholdsOf: thresholdsFromVitestConfig,
  },
];

async function load(source: SuiteSource): Promise<SuiteInput> {
  const summaryFile = path.join(ROOT, source.summaryDir, 'coverage', 'coverage-summary.json');
  const summary: unknown = existsSync(summaryFile)
    ? JSON.parse(readFileSync(summaryFile, 'utf8'))
    : undefined;
  const loaded: unknown = await import(pathToFileURL(path.join(ROOT, source.config)).href);
  const config =
    typeof loaded === 'object' && loaded !== null && 'default' in loaded ? loaded.default : loaded;
  return { suite: source.suite, summary, thresholds: source.thresholdsOf(config) };
}

const problems = findCoverageDrift(await Promise.all(SUITES.map(load)));

if (problems.length > 0) {
  console.error('Coverage threshold drift check failed:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  console.error('Where a value is named, set that threshold (AGENTS.md, coverage ratchet).');
  process.exit(1);
}
console.log(`Coverage thresholds are within 2 points of measured for all ${SUITES.length} suites.`);
