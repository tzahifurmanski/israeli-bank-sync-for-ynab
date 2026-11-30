/**
 * Coverage-ratchet drift check, the pure half. `scripts/check-coverage-drift.ts` is the
 * thin CLI around it.
 *
 * The project rule is that every suite's coverage thresholds are floor(measured - 1) and only go
 * up. The test runners already fail a run that measures BELOW a threshold. Nothing failed when a
 * threshold fell far BEHIND the measurement, so thresholds drifted a few points below measured
 * for months and stopped protecting anything. This module handles only that "too far above" side:
 * a metric whose measured value exceeds its threshold by more than {@link MAX_GAP} points is a
 * problem, and the message names the value to set. It never reports a below-threshold case.
 *
 * It fails loudly on missing or malformed input: a summary with no `total`, a metric that is not
 * a number (istanbul writes the string "Unknown" for an empty denominator), or a configured
 * threshold that is absent. Silence would read as "no drift".
 */
import { isRecord } from '../credentials/op-exec.js';

export const METRICS = ['statements', 'branches', 'functions', 'lines'] as const;
export type Metric = (typeof METRICS)[number];

/** A suite may sit this many points above its threshold before it is time to ratchet. */
export const MAX_GAP = 2;

export interface SuiteInput {
  /** Display name, e.g. `web`. */
  suite: string;
  /** Parsed `coverage-summary.json` (istanbul `json-summary`), or `undefined` when missing. */
  summary: unknown;
  /** The configured thresholds, as the config object holds them. */
  thresholds: unknown;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The threshold the rule asks for: floor(measured - 1). */
export function ratchetTarget(measured: number): number {
  return Math.floor(measured - 1);
}

/** The four `total.<metric>.pct` numbers of an istanbul `json-summary`, or why it has none. */
export function readSummaryTotals(summary: unknown): Record<Metric, unknown> | string {
  if (!isRecord(summary) || !isRecord(summary.total)) {
    return 'summary has no "total" object';
  }
  const total = summary.total;
  const out = {} as Record<Metric, unknown>;
  for (const metric of METRICS) {
    const entry = total[metric];
    out[metric] = isRecord(entry) ? entry.pct : undefined;
  }
  return out;
}

/** `coverageThreshold.global` of a Jest config module's default export. */
export function thresholdsFromJestConfig(config: unknown): unknown {
  if (!isRecord(config) || !isRecord(config.coverageThreshold)) {
    return undefined;
  }
  return config.coverageThreshold.global;
}

/** `test.coverage.thresholds` of a Vitest config module's default export. */
export function thresholdsFromVitestConfig(config: unknown): unknown {
  if (!isRecord(config) || !isRecord(config.test) || !isRecord(config.test.coverage)) {
    return undefined;
  }
  return config.test.coverage.thresholds;
}

/** One problem string per drifted or unreadable metric; empty means every suite is in step. */
export function findCoverageDrift(suites: readonly SuiteInput[]): string[] {
  const problems: string[] = [];
  for (const { suite, summary, thresholds } of suites) {
    if (summary === undefined) {
      problems.push(`${suite}: no coverage summary was written (did the coverage run happen?)`);
      continue;
    }
    const totals = readSummaryTotals(summary);
    if (typeof totals === 'string') {
      problems.push(`${suite}: ${totals}`);
      continue;
    }
    if (!isRecord(thresholds)) {
      problems.push(`${suite}: no coverage thresholds are configured`);
      continue;
    }
    for (const metric of METRICS) {
      const measured = totals[metric];
      const threshold = thresholds[metric];
      if (!isNumber(measured)) {
        problems.push(
          `${suite}: ${metric} measured value is not a number (${JSON.stringify(measured)})`
        );
        continue;
      }
      if (!isNumber(threshold)) {
        problems.push(
          `${suite}: ${metric} threshold is not a number (${JSON.stringify(threshold)})`
        );
        continue;
      }
      if (measured - threshold > MAX_GAP) {
        problems.push(
          `${suite}: ${metric} measured ${measured} is more than ${MAX_GAP} points above its ` +
            `threshold ${threshold}; ratchet it to ${ratchetTarget(measured)} (floor(measured - 1))`
        );
      }
    }
  }
  return problems;
}
