import { describe, it, expect } from '@jest/globals';
import {
  findCoverageDrift,
  ratchetTarget,
  readSummaryTotals,
  thresholdsFromJestConfig,
  thresholdsFromVitestConfig,
  type SuiteInput,
} from './coverage-drift.js';

/** A minimal istanbul `json-summary`: only `total.<metric>.pct` is read. */
function summaryOf(pcts: Record<string, unknown>): unknown {
  const total: Record<string, unknown> = {};
  for (const [metric, pct] of Object.entries(pcts)) {
    total[metric] = { total: 100, covered: 90, skipped: 0, pct };
  }
  return { total };
}

function suite(measured: Record<string, unknown>, thresholds: unknown): SuiteInput {
  return { suite: 'demo', summary: summaryOf(measured), thresholds };
}

const THRESHOLDS = { statements: 90, branches: 80, functions: 85, lines: 91 };

describe('findCoverageDrift', () => {
  it('passes when measured sits exactly at the threshold', () => {
    const measured = { statements: 90, branches: 80, functions: 85, lines: 91 };
    expect(findCoverageDrift([suite(measured, THRESHOLDS)])).toEqual([]);
  });

  it('passes when measured is below the threshold: the test runner owns that side', () => {
    const measured = { statements: 80, branches: 70, functions: 75, lines: 81 };
    expect(findCoverageDrift([suite(measured, THRESHOLDS)])).toEqual([]);
  });

  it('passes at exactly +2.0 on every metric', () => {
    const measured = { statements: 92, branches: 82, functions: 87, lines: 93 };
    expect(findCoverageDrift([suite(measured, THRESHOLDS)])).toEqual([]);
  });

  it('fails at +2.01 and names the value to set, floor(measured - 1)', () => {
    const measured = { statements: 92.01, branches: 80, functions: 85, lines: 91 };
    const problems = findCoverageDrift([suite(measured, THRESHOLDS)]);
    expect(problems).toEqual([
      'demo: statements measured 92.01 is more than 2 points above its threshold 90; ' +
        'ratchet it to 91 (floor(measured - 1))',
    ]);
  });

  it('floors the target: 93.99 asks for 92, a whole 100 asks for 99', () => {
    expect(ratchetTarget(93.99)).toBe(92);
    expect(ratchetTarget(100)).toBe(99);
    expect(ratchetTarget(91)).toBe(90);
  });

  it('reports every drifted metric of every suite, each with its suite name', () => {
    const far = { statements: 99, branches: 99, functions: 99, lines: 99 };
    const problems = findCoverageDrift([
      { suite: 'a', summary: summaryOf(far), thresholds: THRESHOLDS },
      { suite: 'b', summary: summaryOf(far), thresholds: THRESHOLDS },
    ]);
    expect(problems).toHaveLength(8);
    expect(problems.filter((p) => p.startsWith('a: '))).toHaveLength(4);
    expect(problems.filter((p) => p.startsWith('b: '))).toHaveLength(4);
  });

  it('fails loudly when a suite has no summary at all', () => {
    const problems = findCoverageDrift([
      { suite: 'web', summary: undefined, thresholds: THRESHOLDS },
    ]);
    expect(problems).toEqual([
      'web: no coverage summary was written (did the coverage run happen?)',
    ]);
  });

  it('fails loudly when the summary has no total', () => {
    const problems = findCoverageDrift([{ suite: 'web', summary: {}, thresholds: THRESHOLDS }]);
    expect(problems).toEqual(['web: summary has no "total" object']);
  });

  it('fails loudly when a metric is missing from the summary', () => {
    const measured = { statements: 90, branches: 80, functions: 85 };
    const problems = findCoverageDrift([suite(measured, THRESHOLDS)]);
    expect(problems).toEqual(['demo: lines measured value is not a number (undefined)']);
  });

  it('fails loudly when a measured value is not a number ("Unknown", NaN)', () => {
    const measured = { statements: 'Unknown', branches: Number.NaN, functions: 85, lines: 91 };
    const problems = findCoverageDrift([suite(measured, THRESHOLDS)]);
    expect(problems).toEqual([
      'demo: statements measured value is not a number ("Unknown")',
      'demo: branches measured value is not a number (null)',
    ]);
  });

  it('fails loudly when the thresholds are absent or not an object', () => {
    const measured = { statements: 90, branches: 80, functions: 85, lines: 91 };
    const expected = ['demo: no coverage thresholds are configured'];
    expect(findCoverageDrift([suite(measured, undefined)])).toEqual(expected);
    expect(findCoverageDrift([suite(measured, 'x')])).toEqual(expected);
  });

  it('fails loudly when one threshold is missing or non-numeric', () => {
    const measured = { statements: 90, branches: 80, functions: 85, lines: 91 };
    const problems = findCoverageDrift([
      suite(measured, { statements: 90, branches: '80', functions: 85 }),
    ]);
    expect(problems).toEqual([
      'demo: branches threshold is not a number ("80")',
      'demo: lines threshold is not a number (undefined)',
    ]);
  });
});

describe('readSummaryTotals', () => {
  it('returns the four pct values', () => {
    const measured = { statements: 1, branches: 2, functions: 3, lines: 4 };
    expect(readSummaryTotals(summaryOf(measured))).toEqual(measured);
  });

  it('describes a non-object summary', () => {
    expect(readSummaryTotals('nope')).toBe('summary has no "total" object');
  });

  it('leaves a metric whose entry is not an object as undefined', () => {
    expect(readSummaryTotals({ total: { statements: 5 } })).toEqual({
      statements: undefined,
      branches: undefined,
      functions: undefined,
      lines: undefined,
    });
  });
});

describe('threshold extraction', () => {
  it('reads coverageThreshold.global from a Jest config', () => {
    expect(thresholdsFromJestConfig({ coverageThreshold: { global: { lines: 9 } } })).toEqual({
      lines: 9,
    });
  });

  it('reads test.coverage.thresholds from a Vitest config', () => {
    expect(
      thresholdsFromVitestConfig({ test: { coverage: { thresholds: { lines: 9 } } } })
    ).toEqual({ lines: 9 });
  });

  it('returns undefined for a config that does not carry them', () => {
    expect(thresholdsFromJestConfig({})).toBeUndefined();
    expect(thresholdsFromJestConfig(null)).toBeUndefined();
    expect(thresholdsFromJestConfig({ coverageThreshold: {} })).toBeUndefined();
    expect(thresholdsFromVitestConfig({})).toBeUndefined();
    expect(thresholdsFromVitestConfig({ test: {} })).toBeUndefined();
    expect(thresholdsFromVitestConfig(undefined)).toBeUndefined();
  });
});
