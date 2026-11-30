import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { parse as parseYamlDocument } from 'yaml';
import { isRecord } from '../credentials/op-exec.js';

/**
 * CI gate guards.
 *
 * `workflow-guards.test.ts` pins the agent workflows' safety properties and the timeout on every
 * job. Nothing pinned the gates `ci.yml` itself exists to run, so a PR could delete the lint
 * step, a coverage gate or the e2e job and every check would still be green. This suite pins:
 *
 *   1. `ci.yml`'s unit job still runs lint, format check, typecheck, both coverage-gated test
 *      runs, the coverage drift check (after them) and the build, and some job runs the UTC
 *      leg. It asserts on what the steps RUN (the command text), never on step names, so a
 *      rename neither passes nor fails by accident.
 *   2. `ci.yml` still has an `e2e` job that runs Playwright, no job declares `needs` (they all
 *      start at once, so a PR waits for the slowest job, not the sum: DECISIONS #95), and every
 *      job has a bounded `timeout-minutes`.
 *   3. `web/playwright.config.ts` still turns `failOnFlakyTests` and `forbidOnly` on in the CI
 *      profile (read as text, comments stripped).
 *   4. `ci.yml` runs on every change, docs included: neither trigger filters by path. It is the
 *      only workflow that runs `src/ci`, whose guards read the docs, the decision index, the
 *      module map, the route table and the instruction files (DECISIONS #98).
 *   5. Neither `ci.yml`'s coverage-gated sync step nor `src/jest.config.js` narrows that suite away
 *      from `src/ci`.
 *   6. `npm run typecheck` checks every `src/` file, because ts-jest only transpiles them.
 *   7. The secret scan (gitleaks, DECISIONS #108) runs with `--config .gitleaks.toml`, and
 *      that file's allowlist stays one exact file per entry, each tied to named rules.
 *   8. The unit job boots every built MCP server, each under `timeout`, after the build: every
 *      `mcp-servers/<name>/` with a `src/index.ts`, so a new server (the review server,
 *      DECISIONS #131) fails this until CI boots it too.
 *
 * Every check is a pure function of parsed YAML / text, and each has negative controls below that
 * delete or break exactly one thing and expect the exact problem.
 */

const ROOT = process.cwd();
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
const CI_FILE = 'ci.yml';
const UNIT_JOB = 'unit-gates';
const UTC_JOB = 'unit-utc';
const E2E_JOB = 'e2e';
const MACOS_JOB = 'unit-macos';
const NODE22_JOB = 'unit-node22';
const TRIGGERS = ['pull_request', 'push'] as const;

type JsonRecord = Record<string, unknown>;

interface StepInfo {
  run: string;
  env: JsonRecord;
}

function parseWorkflowFile(fileName: string): unknown {
  return parseYamlDocument(fs.readFileSync(path.join(WORKFLOWS_DIR, fileName), 'utf8'));
}

function jobOf(workflow: unknown, name: string): JsonRecord | undefined {
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
    return undefined;
  }
  const job = workflow.jobs[name];
  return isRecord(job) ? job : undefined;
}

function stepsOf(job: JsonRecord): JsonRecord[] {
  return Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
}

/** The `run:` steps of a job, in order, with their step-level `env:`. */
function runStepsOf(job: JsonRecord): StepInfo[] {
  return stepsOf(job).flatMap((step) =>
    typeof step.run === 'string' ? [{ run: step.run, env: isRecord(step.env) ? step.env : {} }] : []
  );
}

function indexOfRun(steps: readonly StepInfo[], pattern: RegExp): number {
  return steps.findIndex((step) => pattern.test(step.run));
}

/** `gitleaks dir . --config .gitleaks.toml ...`: the binary may be a path or quoted. */
const SECRET_SCAN_COMMAND = /gitleaks"?\s+dir\s[^\n]*--config\s+\.gitleaks\.toml(\s|$)/;
const SYNC_COVERAGE_COMMAND = /(^|\s)npm run test:sync\b[^\n]*--coverage\b/;

/** Gates the unit job must run: the label for the message, and what its command looks like. */
const REQUIRED_UNIT_COMMANDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['lint', /(^|\s)npm run lint(\s|$)/],
  ['format check', /(^|\s)npm run format:check(\s|$)/],
  ['typecheck', /(^|\s)npm run typecheck(\s|$)/],
  ['coverage-gated sync suite', SYNC_COVERAGE_COMMAND],
  ['coverage-gated workspace suites', /(^|\s)npm run test:coverage\b[^\n]*--workspaces\b/],
  ['build', /(^|\s)npm run build(\s|$)/],
  ['secret scan with .gitleaks.toml', SECRET_SCAN_COMMAND],
];
const DRIFT_COMMAND = /(^|\s)npm run coverage:drift(\s|$)/;
const COVERAGE_COMMANDS = REQUIRED_UNIT_COMMANDS.filter(([label]) => label.startsWith('coverage'));
const UNIT_TESTS_COMMAND = /^\s*npm (run )?test(\s|$)/;

function timeoutProblem(label: string, job: JsonRecord): string[] {
  const value = job['timeout-minutes'];
  return typeof value === 'number' && value > 0 && value <= 60
    ? []
    : [`${label}: timeout-minutes must be a number > 0 and <= 60, got ${JSON.stringify(value)}`];
}

/** The major of the `engines.node` minimum in the root `package.json` (`>=22.0.0` is 22). */
function minimumNodeMajor(): number {
  const pkg: unknown = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const engines = isRecord(pkg) && isRecord(pkg.engines) ? pkg.engines : {};
  const match = /(\d+)/.exec(String(engines.node));
  return match === null ? 0 : Number(match[1]);
}

/** What `ci.yml` must keep running (guards 1 and 2). */
function findCiGateProblems(ci: unknown): string[] {
  const problems: string[] = [];
  const unit = jobOf(ci, UNIT_JOB);
  if (unit === undefined) {
    problems.push(`${CI_FILE}: no ${UNIT_JOB} job`);
  } else {
    const label = `${CI_FILE}:${UNIT_JOB}`;
    const steps = runStepsOf(unit);
    for (const [name, pattern] of REQUIRED_UNIT_COMMANDS) {
      if (indexOfRun(steps, pattern) === -1) {
        problems.push(`${label}: no step runs the ${name}`);
      }
    }

    const drift = indexOfRun(steps, DRIFT_COMMAND);
    if (drift === -1) {
      problems.push(`${label}: no step runs the coverage drift check`);
    } else if (
      COVERAGE_COMMANDS.some(([, pattern]) => {
        const at = indexOfRun(steps, pattern);
        return at !== -1 && at > drift;
      })
    ) {
      problems.push(`${label}: the coverage drift check must run after both coverage runs`);
    }
  }

  const jobs = isRecord(ci) && isRecord(ci.jobs) ? Object.entries(ci.jobs) : [];
  const utcLeg = jobs.some(
    ([, job]) =>
      isRecord(job) &&
      runStepsOf(job).some((step) => UNIT_TESTS_COMMAND.test(step.run) && step.env.TZ === 'UTC')
  );
  if (!utcLeg) {
    problems.push(`${CI_FILE}: no job runs npm test with TZ: UTC`);
  }

  const e2e = jobOf(ci, E2E_JOB);
  if (e2e === undefined) {
    problems.push(`${CI_FILE}: no ${E2E_JOB} job`);
  } else if (indexOfRun(runStepsOf(e2e), /(^|\s)npx playwright test\b/) === -1) {
    problems.push(`${CI_FILE}:${E2E_JOB}: no step runs the Playwright suite`);
  }

  // macOS is the one platform real syncs run on (DECISIONS #138): the unit suites run there too.
  const macos = jobOf(ci, MACOS_JOB);
  if (macos === undefined) {
    problems.push(`${CI_FILE}: no ${MACOS_JOB} job`);
  } else {
    const label = `${CI_FILE}:${MACOS_JOB}`;
    if (!/^macos-/.test(String(macos['runs-on']))) {
      problems.push(`${label}: must run on a macOS runner`);
    }
    if (indexOfRun(runStepsOf(macos), UNIT_TESTS_COMMAND) === -1) {
      problems.push(`${label}: no step runs npm test`);
    }
    if (indexOfRun(runStepsOf(macos), BUILD_COMMAND) === -1) {
      problems.push(`${label}: no step runs the build`);
    }
  }

  // The declared minimum Node (`engines`) gets the unit suites too (DECISIONS #146).
  const node22 = jobOf(ci, NODE22_JOB);
  if (node22 === undefined) {
    problems.push(`${CI_FILE}: no ${NODE22_JOB} job`);
  } else {
    const label = `${CI_FILE}:${NODE22_JOB}`;
    const minimum = minimumNodeMajor();
    const setups = stepsOf(node22).filter(
      (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')
    );
    const pinned = setups.some(
      (step) => isRecord(step.with) && String(step.with['node-version']) === String(minimum)
    );
    if (!pinned) {
      problems.push(`${label}: setup-node must pin node-version ${minimum} (engines minimum)`);
    }
    if (indexOfRun(runStepsOf(node22), UNIT_TESTS_COMMAND) === -1) {
      problems.push(`${label}: no step runs npm test`);
    }
  }

  if (jobs.length === 0) {
    problems.push(`${CI_FILE}: no jobs`);
  }
  for (const [name, job] of jobs) {
    if (!isRecord(job)) {
      problems.push(`${name}: not a job`);
      continue;
    }
    if (job.needs !== undefined) {
      problems.push(`${CI_FILE}:${name}: must not declare needs (every job starts at once)`);
    }
    problems.push(...timeoutProblem(`${CI_FILE}:${name}`, job));
  }
  return problems;
}

/** Drops `//` and block comments so a commented-out setting cannot satisfy a check. */
function stripJsComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** The CI profile of the Playwright config (guard 3). */
function findPlaywrightProblems(configText: string): string[] {
  const code = stripJsComments(configText);
  const problems: string[] = [];
  for (const option of ['failOnFlakyTests', 'forbidOnly']) {
    if (!new RegExp(`^\\s*${option}:\\s*CI\\s*,`, 'm').test(code)) {
      problems.push(`web/playwright.config.ts: ${option} must be set to CI`);
    }
  }
  return problems;
}

/**
 * `ci.yml` runs on every change, docs included (guard 4). A path filter on either trigger would
 * let a docs-only change merge without `src/ci`, the only place the docs guards run.
 */
function findTriggerProblems(ci: unknown): string[] {
  const on = isRecord(ci) && isRecord(ci.on) ? ci.on : undefined;
  if (on === undefined) {
    return [`${CI_FILE}: no on: triggers`];
  }
  const problems: string[] = [];
  for (const trigger of TRIGGERS) {
    if (!(trigger in on)) {
      problems.push(`${CI_FILE}: on.${trigger} is missing`);
      continue;
    }
    const entry = on[trigger];
    for (const key of ['paths', 'paths-ignore']) {
      if (isRecord(entry) && key in entry) {
        problems.push(
          `${CI_FILE}: on.${trigger} must not filter by ${key} (a docs-only change must still run src/ci)`
        );
      }
    }
  }
  return problems;
}

function isCheckout(step: JsonRecord): boolean {
  return typeof step.uses === 'string' && step.uses.startsWith('actions/checkout');
}

/** Jest flags that stop a run from covering the whole suite. */
const NARROWING_JEST_FLAG =
  /^(--testPathIgnorePatterns|--testPathPatterns?|--testRegex|--roots|--selectProjects|--testNamePattern|-t|--findRelatedTests|--onlyChanged|-o|--changedSince|--shard)(=|$)/;

/**
 * Guard 5: ci.yml's coverage-gated sync suite runs all of src/, src/ci included, because no other
 * job or workflow runs src/ci. Neither the command nor the Jest config may narrow it.
 */
function findSrcCiCoverageProblems(ci: unknown, jestConfigText: string): string[] {
  const problems: string[] = [];
  const label = `${CI_FILE}:${UNIT_JOB}`;
  const unit = jobOf(ci, UNIT_JOB);
  const command = (unit === undefined ? [] : runStepsOf(unit)).find((step) =>
    SYNC_COVERAGE_COMMAND.test(step.run)
  )?.run;
  if (command === undefined) {
    problems.push(`${label}: no step runs the coverage-gated sync suite`);
  } else {
    const args = command.split(/\s+/).filter(Boolean);
    const passed = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
    const narrowing = passed.filter((arg) => !arg.startsWith('-') || NARROWING_JEST_FLAG.test(arg));
    if (narrowing.length > 0) {
      problems.push(
        `${label}: the coverage-gated sync suite must run all of src/ (it is the only run of ` +
          `src/ci), but it passes ${JSON.stringify(narrowing)}`
      );
    }
  }
  // Read line by line, comments dropped: the config's globs contain `/*`, so a block-comment
  // strip would eat code.
  const code = jestConfigText
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  if (!/^\s*roots:\s*\['<rootDir>'\],\s*$/m.test(code)) {
    problems.push(
      "src/jest.config.js: roots must stay ['<rootDir>'] (all of src/, src/ci included)"
    );
  }
  for (const option of ['testPathIgnorePatterns', 'testRegex', 'projects']) {
    if (new RegExp(`^\\s*${option}\\s*:`, 'm').test(code)) {
      problems.push(`src/jest.config.js: ${option} may narrow the suite away from src/ci`);
    }
  }
  return problems;
}

/**
 * ts-jest only transpiles (src/tsconfig.jest.json), so `npm run typecheck` is the one type check
 * every file Jest runs gets (DECISIONS #95). Every `src/` file must be in the root typecheck
 * program, and `npm run typecheck` must still run that program.
 */
function findTypecheckCoverageProblems(
  srcFiles: readonly string[],
  typechecked: ReadonlySet<string>,
  scripts: Readonly<Record<string, unknown>>
): string[] {
  const problems = srcFiles
    .filter((file) => !typechecked.has(file))
    .map(
      (file) => `tsconfig.eslint.json: ${file} is not type-checked, and ts-jest no longer checks it`
    );
  const typecheck = typeof scripts.typecheck === 'string' ? scripts.typecheck : '';
  if (!/(^|&&\s*)npm run typecheck:root\s*$/.test(typecheck)) {
    problems.push('package.json: scripts.typecheck must end by running typecheck:root');
  }
  if (scripts['typecheck:root'] !== 'tsc -p tsconfig.eslint.json --noEmit') {
    problems.push(
      'package.json: scripts["typecheck:root"] must be "tsc -p tsconfig.eslint.json --noEmit"'
    );
  }
  return problems;
}

/** Every `.ts` file under `src/`, repo-relative. */
function srcTypeScriptFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'coverage') {
          walk(rel);
        }
      } else if (entry.name.endsWith('.ts')) {
        out.push(rel);
      }
    }
  };
  walk('src');
  return out.sort();
}

/** The repo-relative files the root typecheck program (tsconfig.eslint.json) checks. */
function rootTypecheckFiles(): Set<string> {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.join(ROOT, 'tsconfig.eslint.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    }
  );
  return new Set((parsed?.fileNames ?? []).map((file) => path.relative(ROOT, file)));
}

const BUILD_COMMAND = /(^|\s)npm run build(\s|$)/;

/** Every MCP server in the repository: each `mcp-servers/<name>/` that has a `src/index.ts`. */
function mcpServerNames(): string[] {
  return fs
    .readdirSync(path.join(ROOT, 'mcp-servers'), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(ROOT, 'mcp-servers', entry.name, 'src', 'index.ts'))
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Guard 8: `ci.yml`'s unit job boots each built MCP server (an ESM import that resolves under
 * `tsc --noEmit` but not at run time only shows up there), on an uncommented line, under
 * `timeout` so a hang fails instead of eating the job, and after the build that makes `dist/`.
 */
function findMcpSmokeProblems(
  ci: unknown,
  servers: readonly string[],
  jobName: string = UNIT_JOB,
  wrapper: string = 'timeout\\s+\\d+'
): string[] {
  const label = `${CI_FILE}:${jobName}`;
  const unit = jobOf(ci, jobName);
  const steps = unit === undefined ? [] : runStepsOf(unit);
  const build = indexOfRun(steps, BUILD_COMMAND);
  const problems: string[] = [];
  for (const name of servers) {
    const boot = new RegExp(`\\b${wrapper}\\s+node\\s+mcp-servers/${name}/dist/index\\.js\\b`);
    const at = steps.findIndex((step) =>
      step.run.split('\n').some((line) => !line.trimStart().startsWith('#') && boot.test(line))
    );
    if (at === -1) {
      problems.push(`${label}: no step boots the built ${name} MCP server under timeout`);
    } else if (build === -1 || at < build) {
      problems.push(`${label}: the ${name} MCP server must be booted after the build`);
    }
  }
  return problems;
}

/** macOS has no `timeout`: the same boot under perl's `alarm`, which survives the exec. */
const MACOS_WRAPPER = "perl\\s+-e\\s+'alarm\\s+\\d+;\\s*exec\\s+@ARGV'";

/** Rules every workflow this suite pins must keep: least privilege and no persisted token. */
function findHygieneProblems(fileName: string, workflow: unknown): string[] {
  const problems: string[] = [];
  const on = isRecord(workflow) && isRecord(workflow.on) ? workflow.on : {};
  if ('pull_request_target' in on) {
    problems.push(`${fileName}: must not use pull_request_target`);
  }
  const jobs = isRecord(workflow) && isRecord(workflow.jobs) ? Object.entries(workflow.jobs) : [];
  for (const [name, job] of jobs) {
    if (!isRecord(job)) {
      continue;
    }
    const permissions = isRecord(job.permissions) ? job.permissions : {};
    if (Object.keys(permissions).join() !== 'contents' || permissions.contents !== 'read') {
      problems.push(`${fileName}:${name}: permissions must be exactly contents: read`);
    }
    for (const step of stepsOf(job)) {
      const withBlock = isRecord(step.with) ? step.with : {};
      if (isCheckout(step) && withBlock['persist-credentials'] !== false) {
        problems.push(`${fileName}:${name}: actions/checkout must set persist-credentials: false`);
      }
    }
  }
  return problems;
}

/**
 * The allowlist rules of `.gitleaks.toml` (guard 7). Each `[[allowlists]]` block must name its
 * `targetRules`, and every path in it must be ONE file: an anchored regex of literal characters
 * ending in a file extension, so `patches/**` or `^patches/` can never creep in. No block at all
 * is the normal state since DECISIONS #119 removed the one key the tree carried (DECISIONS #119).
 *
 * There is no TOML parser among the dependencies, so the headers are read the way TOML and
 * gitleaks read them: spaces inside the brackets, a quoted key, a trailing comment, any case
 * (gitleaks loads its config through viper, which folds key case). A spelling this reader still
 * misses must not slip through, so every line that looks like an allowlist table header is ALSO
 * counted on its own, and that count must equal the number of blocks validated.
 */
const SINGLE_FILE_PATH = /^\^(?:[A-Za-z0-9_\-/]|\\[.+])+\\\.[A-Za-z0-9]+\$$/;

/** A top-level `[[allowlists]]` header, however TOML lets it be written. */
const ALLOWLISTS_HEADER = /^\s*\[\[\s*(["']?)allowlists\1\s*\]\]\s*(?:#.*)?$/i;
/** The deprecated global `[allowlist]` table: it would exempt every rule. */
const GLOBAL_ALLOWLIST_HEADER = /^\s*\[\s*(["']?)allowlist\1\s*\]\s*(?:#.*)?$/i;
/** Any table header that names an allowlist (`[[rules.allowlists]]` too), counted on its own. */
const ANY_ALLOWLIST_HEADER = /^\s*\[\[?[^\]#]*allowlist/i;
/** An allowlist written as a key, not a header: `allowlists = [{ … }]`, `allowlist.paths = …`. */
const ALLOWLIST_AS_KEY = /^\s*(["']?)allowlists?\1\s*[=.]/i;
/** A key that allowlists by content or commit rather than by file, quoted or not, any case. */
const BROAD_ALLOWLIST_KEY = /^\s*(["']?)(regexes|stopwords|commits)\1\s*=/im;

/** The non-comment lines of a TOML text. */
const activeLines = (toml: string): string[] =>
  toml.split('\n').filter((line) => !line.trimStart().startsWith('#'));

/** The text of each `[[allowlists]]` block, up to the next table header. */
function allowlistBlocks(toml: string): string[] {
  const blocks: string[][] = [];
  let current: string[] | undefined;
  for (const line of activeLines(toml)) {
    if (ALLOWLISTS_HEADER.test(line)) {
      current = [];
      blocks.push(current);
    } else if (/^\s*\[/.test(line)) {
      current = undefined;
    } else {
      current?.push(line);
    }
  }
  return blocks.map((block) => block.join('\n'));
}

/** Every non-comment line that looks like a table header naming an allowlist. */
function allowlistHeaderLines(toml: string): string[] {
  return activeLines(toml).filter((line) => ANY_ALLOWLIST_HEADER.test(line));
}

function findGitleaksConfigProblems(toml: string): string[] {
  const problems: string[] = [];
  const lines = activeLines(toml);
  if (!lines.some((line) => /^\s*useDefault\s*=\s*true\s*(?:#.*)?$/.test(line))) {
    problems.push('.gitleaks.toml: must extend the default rules (useDefault = true)');
  }
  const globals = lines.filter((line) => GLOBAL_ALLOWLIST_HEADER.test(line)).length;
  if (globals > 0) {
    problems.push('.gitleaks.toml: use [[allowlists]] with targetRules, not a global [allowlist]');
  }
  for (const line of lines.filter((l) => ALLOWLIST_AS_KEY.test(l))) {
    problems.push(`.gitleaks.toml: write "${line.trim()}" as an [[allowlists]] block`);
  }
  const blocks = allowlistBlocks(toml);
  const headers = allowlistHeaderLines(toml).length - globals;
  if (headers !== blocks.length) {
    problems.push(
      `.gitleaks.toml: ${headers} allowlist headers but ${blocks.length} [[allowlists]] blocks ` +
        'read: spell each one [[allowlists]]'
    );
  }
  for (const [i, block] of blocks.entries()) {
    const label = `.gitleaks.toml allowlist #${i + 1}`;
    if (!/^\s*targetRules\s*=\s*\[\s*"[^"]+"/m.test(block)) {
      problems.push(`${label}: must name targetRules (an entry for every rule is too broad)`);
    }
    if (BROAD_ALLOWLIST_KEY.test(block)) {
      problems.push(
        `${label}: allowlist by exact file path only, not regexes, stopwords or commits`
      );
    }
    const pathsLine = /^\s*paths\s*=\s*\[(.*)\]\s*$/m.exec(block);
    if (pathsLine === null) {
      problems.push(`${label}: has no paths`);
      continue;
    }
    const entries = [...(pathsLine[1] ?? '').matchAll(/'''([^']*)'''|"([^"]*)"|'([^']*)'/g)].map(
      (m) => m[1] ?? m[2] ?? m[3] ?? ''
    );
    for (const entry of entries) {
      if (!SINGLE_FILE_PATH.test(entry)) {
        problems.push(`${label}: path ${entry} is not exactly one file`);
      }
    }
  }
  return problems;
}

const GITLEAKS_TEXT = fs.readFileSync(path.join(ROOT, '.gitleaks.toml'), 'utf8');

const CI = parseWorkflowFile(CI_FILE);
// `undefined` when the file is gone, so the failure names the missing workflow, not an ENOENT.
const PLAYWRIGHT_TEXT = fs.readFileSync(path.join(ROOT, 'web', 'playwright.config.ts'), 'utf8');
const JEST_CONFIG_TEXT = fs.readFileSync(path.join(ROOT, 'src', 'jest.config.js'), 'utf8');
const PACKAGE_JSON: unknown = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const SCRIPTS =
  isRecord(PACKAGE_JSON) && isRecord(PACKAGE_JSON.scripts) ? PACKAGE_JSON.scripts : {};

function clone(workflow: unknown): JsonRecord {
  const copy: unknown = structuredClone(workflow);
  if (!isRecord(copy)) {
    throw new Error('workflow is not a mapping');
  }
  return copy;
}

/** A copy of `ci.yml` with `edit` applied to its parsed form. */
function mutatedCi(edit: (ci: JsonRecord) => void): unknown {
  const copy = clone(CI);
  edit(copy);
  return copy;
}

/** The trigger entry `trigger` of a parsed workflow, made a mapping if it was empty. */
function triggerOf(workflow: JsonRecord, trigger: string): JsonRecord {
  const on = isRecord(workflow.on) ? workflow.on : {};
  const entry = isRecord(on[trigger]) ? on[trigger] : {};
  on[trigger] = entry;
  workflow.on = on;
  return entry;
}

function jobRecord(workflow: JsonRecord, name: string): JsonRecord {
  const job = jobOf(workflow, name);
  if (job === undefined) {
    throw new Error(`no job ${name}`);
  }
  return job;
}

/** Removes every step of `job` whose `run` matches `pattern`. */
function dropSteps(job: JsonRecord, pattern: RegExp): void {
  job.steps = stepsOf(job).filter(
    (step) => !(typeof step.run === 'string' && pattern.test(step.run))
  );
}

describe('the real workflows satisfy the CI gate guards', () => {
  it('ci.yml runs every gate', () => {
    expect(findCiGateProblems(CI)).toEqual([]);
  });

  it('web/playwright.config.ts fails on flaky tests and forbids .only in CI', () => {
    expect(findPlaywrightProblems(PLAYWRIGHT_TEXT)).toEqual([]);
  });

  it('ci.yml runs on every change, docs included', () => {
    expect(findTriggerProblems(CI)).toEqual([]);
  });

  it('ci.yml runs all of src/ci in its coverage-gated sync suite', () => {
    expect(findSrcCiCoverageProblems(CI, JEST_CONFIG_TEXT)).toEqual([]);
  });

  it('npm run typecheck checks every src/ file, now that ts-jest only transpiles', () => {
    const files = srcTypeScriptFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(path.join('src', 'ci', 'ci-gates.test.ts'));
    expect(findTypecheckCoverageProblems(files, rootTypecheckFiles(), SCRIPTS)).toEqual([]);
  });

  it('ci.yml keeps least privilege and no persisted token', () => {
    expect(findHygieneProblems(CI_FILE, CI)).toEqual([]);
  });

  it('ci.yml boots every built MCP server, under timeout, after the build', () => {
    const servers = mcpServerNames();
    expect(servers).toEqual(['israeli-banks', 'review', 'ynab']);
    expect(findMcpSmokeProblems(CI, servers)).toEqual([]);
    expect(findMcpSmokeProblems(CI, servers, MACOS_JOB, MACOS_WRAPPER)).toEqual([]);
  });

  it('.gitleaks.toml allowlists single files only', () => {
    expect(findGitleaksConfigProblems(GITLEAKS_TEXT)).toEqual([]);
  });

  // DECISIONS #119 removed the OneZero key from the scrapers patch, and with it the entry for it: the
  // patches are scanned like every other file (key-material.test.ts guards them as well).
  it('.gitleaks.toml exempts no file under patches/', () => {
    const active = GITLEAKS_TEXT.split('\n').filter((line) => !line.trimStart().startsWith('#'));
    expect(active.filter((line) => /patches/.test(line))).toEqual([]);
  });

  // The config allowlists NOTHING today. Adding an entry means changing this expectation on
  // purpose, in the same change, with the reason in the entry (DECISIONS #108, #119).
  it('.gitleaks.toml has no allowlist at all, counted two independent ways', () => {
    expect(allowlistBlocks(GITLEAKS_TEXT)).toEqual([]);
    const headerLike = /^\s*\[\[?\s*["']?allowlists?["']?\s*\]?\]\s*(?:#.*)?$/i;
    expect(GITLEAKS_TEXT.split('\n').filter((line) => headerLike.test(line))).toEqual([]);
    expect(allowlistHeaderLines(GITLEAKS_TEXT)).toEqual([]);
  });
});

describe('secret scan guards — negative controls', () => {
  it('flags the scan run without --config .gitleaks.toml', () => {
    const ci = mutatedCi((c) => {
      for (const step of stepsOf(jobRecord(c, UNIT_JOB))) {
        if (typeof step.run === 'string' && step.run.includes('gitleaks')) {
          step.run = step.run.replace(' --config .gitleaks.toml', '');
        }
      }
    });
    expect(findCiGateProblems(ci)).toEqual([
      `${CI_FILE}:${UNIT_JOB}: no step runs the secret scan with .gitleaks.toml`,
    ]);
  });

  const GOOD = `[extend]
useDefault = true
[[allowlists]]
targetRules = ["private-key"]
paths = ['''^patches/israeli-bank-scrapers\\+6\\.13\\.0\\.patch$''']
`;

  it('accepts the committed shape', () => {
    expect(findGitleaksConfigProblems(GOOD)).toEqual([]);
  });

  it.each<[string, string]>([
    ['a directory glob', "'''^patches/.*'''"],
    ['a bare directory', "'''^patches/'''"],
    ['an unanchored name', "'''israeli-bank-scrapers.*'''"],
    ['a wildcard in the file name', "'''^patches/israeli-bank-scrapers.*\\.patch$'''"],
    ['an alternation', "'''^patches/a\\.patch$|^b\\.patch$'''"],
  ])('flags %s as wider than one file', (_name, entry) => {
    const toml = GOOD.replace(/paths = \[.*\]/, () => `paths = [${entry}]`);
    expect(findGitleaksConfigProblems(toml)).toEqual([
      expect.stringContaining('is not exactly one file'),
    ]);
  });

  it('flags an allowlist with no targetRules, a global [allowlist] and dropped defaults', () => {
    expect(findGitleaksConfigProblems(GOOD.replace('targetRules = ["private-key"]\n', ''))).toEqual(
      [expect.stringContaining('must name targetRules')]
    );
    expect(findGitleaksConfigProblems(`${GOOD}[allowlist]\npaths = ['''x''']\n`)).toEqual([
      expect.stringContaining('not a global [allowlist]'),
    ]);
    expect(findGitleaksConfigProblems(GOOD.replace('useDefault = true', ''))).toEqual([
      expect.stringContaining('must extend the default rules'),
    ]);
  });

  it('flags a regexes allowlist, and accepts a config with no allowlist at all', () => {
    expect(findGitleaksConfigProblems(`${GOOD}regexes = ['''.*''']\n`)).toEqual([
      expect.stringContaining('exact file path only'),
    ]);
    expect(findGitleaksConfigProblems('[extend]\nuseDefault = true\n')).toEqual([]);
  });

  it('still checks every entry when there are several, and flags one with no paths', () => {
    const second = `[[allowlists]]\ntargetRules = ["generic-api-key"]\npaths = ['''^a/.*''']\n`;
    expect(findGitleaksConfigProblems(`${GOOD}${second}`)).toEqual([
      '.gitleaks.toml allowlist #2: path ^a/.* is not exactly one file',
    ]);
    expect(findGitleaksConfigProblems(GOOD.replace(/paths = \[.*\]\n/, ''))).toEqual([
      '.gitleaks.toml allowlist #1: has no paths',
    ]);
  });

  // TOML (and gitleaks, through viper's case folding) accepts these spellings of the same table.
  // Each one, holding a path that exempts the whole tree, must still be read and refused.
  const WIDE = `targetRules = ["private-key"]\npaths = ['''.*''']\n`;
  it.each<[string, string]>([
    ['spaces inside the brackets', '[[ allowlists ]]'],
    ['a trailing comment', '[[allowlists]] # the reason'],
    ['upper case', '[[ALLOWLISTS]]'],
    ['a quoted key', '[["allowlists"]]'],
  ])('reads an allowlist header with %s, and refuses its wide path', (_name, header) => {
    const toml = `[extend]\nuseDefault = true\n${header}\n${WIDE}`;
    expect(allowlistBlocks(toml)).toHaveLength(1);
    expect(findGitleaksConfigProblems(toml)).toEqual([
      '.gitleaks.toml allowlist #1: path .* is not exactly one file',
    ]);
  });

  it('accepts a valid single-file entry written with spaces and a comment', () => {
    const toml = GOOD.replace('[[allowlists]]', '[[ allowlists ]]  # one fixture file');
    expect(findGitleaksConfigProblems(toml)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a global [allowlist], any case', `[ AllowList ]\n${WIDE}`, 'not a global [allowlist]'],
    ['a rule-level allowlist', `[[rules.allowlists]]\n${WIDE}`, '1 allowlist headers but 0'],
    [
      'an allowlist written as a key',
      `allowlists = [{ paths = ['''.*'''] }]\n`,
      'as an [[allowlists]] block',
    ],
    ['a dotted allowlist key', `allowlist.paths = ['''.*''']\n`, 'as an [[allowlists]] block'],
    [
      'a quoted regexes key',
      `[[allowlists]]\ntargetRules = ["x"]\npaths = ['''^a\\.b$''']\n"regexes" = ['''.*''']\n`,
      'exact file path only',
    ],
  ])('flags %s', (_name, body, problem) => {
    const problems = findGitleaksConfigProblems(`[extend]\nuseDefault = true\n${body}`);
    expect(problems).toContainEqual(expect.stringContaining(problem));
  });
});

describe('findCiGateProblems — negative controls', () => {
  it.each<[string, RegExp, string]>([
    ['lint', /npm run lint(\s|$)/, 'no step runs the lint'],
    ['format check', /npm run format:check/, 'no step runs the format check'],
    ['typecheck', /npm run typecheck/, 'no step runs the typecheck'],
    ['sync coverage', /test:sync[^\n]*--coverage/, 'no step runs the coverage-gated sync suite'],
    [
      'workspace coverage',
      /test:coverage[^\n]*--workspaces/,
      'no step runs the coverage-gated workspace suites',
    ],
    ['build', /npm run build(\s|$)/, 'no step runs the build'],
    ['secret scan', /gitleaks/, 'no step runs the secret scan with .gitleaks.toml'],
    ['drift check', /coverage:drift/, 'no step runs the coverage drift check'],
  ])('flags a unit job without the %s step', (_name, pattern, message) => {
    const ci = mutatedCi((c) => dropSteps(jobRecord(c, UNIT_JOB), pattern));
    expect(findCiGateProblems(ci)).toEqual([`${CI_FILE}:${UNIT_JOB}: ${message}`]);
  });

  it('flags a lint step reduced to lint:fix, which is not a gate', () => {
    const ci = mutatedCi((c) => {
      for (const step of stepsOf(jobRecord(c, UNIT_JOB))) {
        if (step.run === 'npm run lint') {
          step.run = 'npm run lint:fix';
        }
      }
    });
    expect(findCiGateProblems(ci)).toEqual([`${CI_FILE}:${UNIT_JOB}: no step runs the lint`]);
  });

  it('flags the coverage drift check placed before a coverage run', () => {
    const ci = mutatedCi((c) => {
      const job = jobRecord(c, UNIT_JOB);
      const steps = stepsOf(job);
      const drift = steps.findIndex((s) => s.run === 'npm run coverage:drift');
      const first = steps.findIndex((s) => typeof s.run === 'string' && /test:sync/.test(s.run));
      const [moved] = steps.splice(drift, 1);
      if (moved === undefined) {
        throw new Error('drift step not found');
      }
      steps.splice(first, 0, moved);
      job.steps = steps;
    });
    expect(findCiGateProblems(ci)).toEqual([
      `${CI_FILE}:${UNIT_JOB}: the coverage drift check must run after both coverage runs`,
    ]);
  });

  it('flags a missing UTC leg, and one whose TZ is not UTC', () => {
    const expected = [`${CI_FILE}: no job runs npm test with TZ: UTC`];
    expect(
      findCiGateProblems(mutatedCi((c) => dropSteps(jobRecord(c, UTC_JOB), /^npm test$/)))
    ).toEqual(expected);
    expect(
      findCiGateProblems(
        mutatedCi((c) => {
          for (const step of stepsOf(jobRecord(c, UTC_JOB))) {
            if (step.run === 'npm test') {
              step.env = { TZ: 'Asia/Jerusalem' };
            }
          }
        })
      )
    ).toEqual(expected);
  });

  it('accepts the UTC leg in any job, the unit job included', () => {
    const moved = mutatedCi((c) => {
      const utc = stepsOf(jobRecord(c, UTC_JOB)).find((s) => s.run === 'npm test');
      if (utc === undefined) {
        throw new Error('UTC step not found');
      }
      const unit = jobRecord(c, UNIT_JOB);
      unit.steps = [...stepsOf(unit), utc];
      if (isRecord(c.jobs)) {
        delete c.jobs[UTC_JOB];
      }
    });
    expect(findCiGateProblems(moved)).toEqual([]);
  });

  it('flags a deleted unit job and a deleted e2e job', () => {
    const noUnit = mutatedCi((c) => {
      if (isRecord(c.jobs)) {
        delete c.jobs[UNIT_JOB];
      }
    });
    expect(findCiGateProblems(noUnit)).toEqual([`${CI_FILE}: no ${UNIT_JOB} job`]);
    const noE2e = mutatedCi((c) => {
      if (isRecord(c.jobs)) {
        delete c.jobs[E2E_JOB];
      }
    });
    expect(findCiGateProblems(noE2e)).toEqual([`${CI_FILE}: no ${E2E_JOB} job`]);
  });

  it('flags a deleted macOS job, one on another runner, and one that runs no tests', () => {
    const gone = mutatedCi((c) => {
      if (isRecord(c.jobs)) {
        delete c.jobs[MACOS_JOB];
      }
    });
    expect(findCiGateProblems(gone)).toEqual([`${CI_FILE}: no ${MACOS_JOB} job`]);
    const linux = mutatedCi((c) => {
      jobRecord(c, MACOS_JOB)['runs-on'] = 'ubuntu-latest';
    });
    expect(findCiGateProblems(linux)).toEqual([
      `${CI_FILE}:${MACOS_JOB}: must run on a macOS runner`,
    ]);
    const noTests = mutatedCi((c) => dropSteps(jobRecord(c, MACOS_JOB), /^npm test$/));
    expect(findCiGateProblems(noTests)).toEqual([`${CI_FILE}:${MACOS_JOB}: no step runs npm test`]);
  });

  it('flags a macOS job with no build', () => {
    const noBuild = mutatedCi((c) => dropSteps(jobRecord(c, MACOS_JOB), BUILD_COMMAND));
    expect(findCiGateProblems(noBuild)).toEqual([
      `${CI_FILE}:${MACOS_JOB}: no step runs the build`,
    ]);
  });

  it('flags a deleted Node 22 job, a wrong Node version and a job that runs no tests', () => {
    const gone = mutatedCi((c) => {
      if (isRecord(c.jobs)) {
        delete c.jobs[NODE22_JOB];
      }
    });
    expect(findCiGateProblems(gone)).toEqual([`${CI_FILE}: no ${NODE22_JOB} job`]);
    const wrong = mutatedCi((c) => {
      for (const step of stepsOf(jobRecord(c, NODE22_JOB))) {
        if (isRecord(step.with) && 'node-version' in step.with) {
          step.with['node-version'] = '26';
        }
      }
    });
    expect(findCiGateProblems(wrong)).toEqual([
      `${CI_FILE}:${NODE22_JOB}: setup-node must pin node-version ${minimumNodeMajor()} (engines minimum)`,
    ]);
    const noTests = mutatedCi((c) => dropSteps(jobRecord(c, NODE22_JOB), /^npm test$/));
    expect(findCiGateProblems(noTests)).toEqual([
      `${CI_FILE}:${NODE22_JOB}: no step runs npm test`,
    ]);
  });

  it('flags an e2e job that no longer runs Playwright', () => {
    const noPlaywright = mutatedCi((c) => dropSteps(jobRecord(c, E2E_JOB), /playwright test/));
    expect(findCiGateProblems(noPlaywright)).toEqual([
      `${CI_FILE}:${E2E_JOB}: no step runs the Playwright suite`,
    ]);
  });

  it.each<[string, string, string]>([
    ['e2e on the unit job (the old serial layout)', E2E_JOB, UNIT_JOB],
    ['the UTC leg on the unit job', UTC_JOB, UNIT_JOB],
  ])('flags a job that waits on another: %s', (_name, job, needs) => {
    const ci = mutatedCi((c) => {
      jobRecord(c, job).needs = needs;
    });
    expect(findCiGateProblems(ci)).toEqual([
      `${CI_FILE}:${job}: must not declare needs (every job starts at once)`,
    ]);
  });

  it('flags a job with no, or an unbounded, timeout-minutes', () => {
    const none = mutatedCi((c) => {
      delete jobRecord(c, UNIT_JOB)['timeout-minutes'];
    });
    expect(findCiGateProblems(none)).toEqual([
      `${CI_FILE}:${UNIT_JOB}: timeout-minutes must be a number > 0 and <= 60, got undefined`,
    ]);
    const huge = mutatedCi((c) => {
      jobRecord(c, E2E_JOB)['timeout-minutes'] = 360;
    });
    expect(findCiGateProblems(huge)).toEqual([
      `${CI_FILE}:${E2E_JOB}: timeout-minutes must be a number > 0 and <= 60, got 360`,
    ]);
  });

  it('flags a workflow with no jobs at all', () => {
    expect(findCiGateProblems({})).toEqual([
      `${CI_FILE}: no ${UNIT_JOB} job`,
      `${CI_FILE}: no job runs npm test with TZ: UTC`,
      `${CI_FILE}: no ${E2E_JOB} job`,
      `${CI_FILE}: no ${MACOS_JOB} job`,
      `${CI_FILE}: no ${NODE22_JOB} job`,
      `${CI_FILE}: no jobs`,
    ]);
  });
});

describe('findPlaywrightProblems — negative controls', () => {
  const GOOD = 'forbidOnly: CI,\n  failOnFlakyTests: CI,\n';

  it('accepts the CI profile lines', () => {
    expect(findPlaywrightProblems(GOOD)).toEqual([]);
  });

  it('flags each option when it is removed', () => {
    expect(findPlaywrightProblems('forbidOnly: CI,\n')).toEqual([
      'web/playwright.config.ts: failOnFlakyTests must be set to CI',
    ]);
    expect(findPlaywrightProblems('failOnFlakyTests: CI,\n')).toEqual([
      'web/playwright.config.ts: forbidOnly must be set to CI',
    ]);
  });

  it('flags an option switched off, or only mentioned in a comment', () => {
    expect(findPlaywrightProblems('forbidOnly: CI,\nfailOnFlakyTests: false,\n')).toEqual([
      'web/playwright.config.ts: failOnFlakyTests must be set to CI',
    ]);
    expect(
      findPlaywrightProblems(
        'forbidOnly: CI,\n// failOnFlakyTests: CI,\n/* failOnFlakyTests: CI, */\n'
      )
    ).toEqual(['web/playwright.config.ts: failOnFlakyTests must be set to CI']);
  });
});

describe('findTriggerProblems — negative controls', () => {
  it.each(TRIGGERS)('flags a paths-ignore filter on %s', (trigger) => {
    const ci = mutatedCi((c) => {
      triggerOf(c, trigger)['paths-ignore'] = ['**.md', 'docs/**'];
    });
    expect(findTriggerProblems(ci)).toEqual([
      `${CI_FILE}: on.${trigger} must not filter by paths-ignore (a docs-only change must still run src/ci)`,
    ]);
  });

  it.each(TRIGGERS)('flags a paths filter on %s', (trigger) => {
    const ci = mutatedCi((c) => {
      triggerOf(c, trigger).paths = ['src/**'];
    });
    expect(findTriggerProblems(ci)).toEqual([
      `${CI_FILE}: on.${trigger} must not filter by paths (a docs-only change must still run src/ci)`,
    ]);
  });

  it('flags a missing trigger and a workflow with none', () => {
    const noPush = mutatedCi((c) => {
      if (isRecord(c.on)) {
        delete c.on.push;
      }
    });
    expect(findTriggerProblems(noPush)).toEqual([`${CI_FILE}: on.push is missing`]);
    expect(findTriggerProblems({})).toEqual([`${CI_FILE}: no on: triggers`]);
  });

  it('accepts a branch filter, which is not a path filter', () => {
    const ci = mutatedCi((c) => {
      triggerOf(c, 'pull_request').branches = ['main'];
    });
    expect(findTriggerProblems(ci)).toEqual([]);
  });
});

describe('findSrcCiCoverageProblems — negative controls', () => {
  function withSyncCommand(run: string): unknown {
    return mutatedCi((c) => {
      for (const step of stepsOf(jobRecord(c, UNIT_JOB))) {
        if (typeof step.run === 'string' && SYNC_COVERAGE_COMMAND.test(step.run)) {
          step.run = run;
        }
      }
    });
  }

  it.each<[string, string, string]>([
    ['a path', 'npm run test:sync -- --coverage src/sync', '["src/sync"]'],
    [
      'an ignore pattern',
      'npm run test:sync -- --coverage --testPathIgnorePatterns=ci/',
      '["--testPathIgnorePatterns=ci/"]',
    ],
    ['a shard', 'npm run test:sync -- --coverage --shard=1/2', '["--shard=1/2"]'],
  ])('flags a sync coverage step narrowed by %s', (_name, run, passed) => {
    expect(findSrcCiCoverageProblems(withSyncCommand(run), JEST_CONFIG_TEXT)).toEqual([
      `${CI_FILE}:${UNIT_JOB}: the coverage-gated sync suite must run all of src/ (it is the ` +
        `only run of src/ci), but it passes ${passed}`,
    ]);
  });

  it('accepts flags that do not narrow the suite', () => {
    const ci = withSyncCommand('npm run test:sync -- --coverage --silent --maxWorkers=2');
    expect(findSrcCiCoverageProblems(ci, JEST_CONFIG_TEXT)).toEqual([]);
  });

  it('flags a missing sync coverage step', () => {
    const ci = mutatedCi((c) => dropSteps(jobRecord(c, UNIT_JOB), SYNC_COVERAGE_COMMAND));
    expect(findSrcCiCoverageProblems(ci, JEST_CONFIG_TEXT)).toEqual([
      `${CI_FILE}:${UNIT_JOB}: no step runs the coverage-gated sync suite`,
    ]);
  });

  it('flags a Jest config that narrows its roots or ignores paths, but not in a comment', () => {
    const narrowed = JEST_CONFIG_TEXT.replace(
      "roots: ['<rootDir>'],",
      "roots: ['<rootDir>/sync'],\n  testPathIgnorePatterns: ['/ci/'],"
    );
    expect(findSrcCiCoverageProblems(CI, narrowed)).toEqual([
      "src/jest.config.js: roots must stay ['<rootDir>'] (all of src/, src/ci included)",
      'src/jest.config.js: testPathIgnorePatterns may narrow the suite away from src/ci',
    ]);
    const commented = JEST_CONFIG_TEXT.replace(
      "roots: ['<rootDir>'],",
      "roots: ['<rootDir>'],\n  // testPathIgnorePatterns: ['/ci/'],"
    );
    expect(findSrcCiCoverageProblems(CI, commented)).toEqual([]);
  });
});

describe('findTypecheckCoverageProblems — negative controls', () => {
  const GOOD_SCRIPTS = {
    typecheck: 'npm run typecheck --workspaces --if-present && npm run typecheck:root',
    'typecheck:root': 'tsc -p tsconfig.eslint.json --noEmit',
  };

  it('flags a src/ file the typecheck program leaves out', () => {
    const files = ['src/sync/a.ts', 'src/ci/b.test.ts'];
    expect(findTypecheckCoverageProblems(files, new Set(['src/sync/a.ts']), GOOD_SCRIPTS)).toEqual([
      'tsconfig.eslint.json: src/ci/b.test.ts is not type-checked, and ts-jest no longer checks it',
    ]);
  });

  it('flags a typecheck script that no longer runs the root program, or runs another one', () => {
    const files = ['src/sync/a.ts'];
    const checked = new Set(files);
    expect(
      findTypecheckCoverageProblems(files, checked, {
        typecheck: 'npm run typecheck --workspaces --if-present',
        'typecheck:root': 'tsc -p src/tsconfig.jest.json --noEmit',
      })
    ).toEqual([
      'package.json: scripts.typecheck must end by running typecheck:root',
      'package.json: scripts["typecheck:root"] must be "tsc -p tsconfig.eslint.json --noEmit"',
    ]);
  });

  it('accepts the scripts as they are', () => {
    expect(
      findTypecheckCoverageProblems(['src/a.ts'], new Set(['src/a.ts']), GOOD_SCRIPTS)
    ).toEqual([]);
  });
});

describe('findMcpSmokeProblems — negative controls (guard 8)', () => {
  const SERVERS = ['israeli-banks', 'review', 'ynab'];
  const BOOT = /node mcp-servers\/review\/dist\/index\.js/;

  /** Rewrites the review server's boot line in every step that has one. */
  function editReviewBoot(rewrite: (line: string) => string): unknown {
    return mutatedCi((ci) => {
      for (const step of stepsOf(jobRecord(ci, UNIT_JOB))) {
        if (typeof step.run === 'string' && BOOT.test(step.run)) {
          step.run = step.run
            .split('\n')
            .map((line) => (BOOT.test(line) ? rewrite(line) : line))
            .join('\n');
        }
      }
    });
  }

  it('flags a server that is no longer booted', () => {
    expect(
      findMcpSmokeProblems(
        editReviewBoot(() => ''),
        SERVERS
      )
    ).toEqual(['ci.yml:unit-gates: no step boots the built review MCP server under timeout']);
  });

  it('flags a boot without timeout, and one left only in a comment', () => {
    const noTimeout = editReviewBoot((line) => line.replace(/timeout \d+ /, ''));
    const commented = editReviewBoot((line) => `# ${line.trim()}`);
    for (const ci of [noTimeout, commented]) {
      expect(findMcpSmokeProblems(ci, SERVERS)).toEqual([
        'ci.yml:unit-gates: no step boots the built review MCP server under timeout',
      ]);
    }
  });

  it('flags a boot placed before the build, and one with no build at all', () => {
    const beforeBuild = mutatedCi((ci) => {
      const job = jobRecord(ci, UNIT_JOB);
      const steps = stepsOf(job);
      const smoke = steps.find((s) => typeof s.run === 'string' && BOOT.test(s.run));
      job.steps = [smoke, ...steps.filter((s) => s !== smoke)];
    });
    expect(findMcpSmokeProblems(beforeBuild, ['review'])).toEqual([
      'ci.yml:unit-gates: the review MCP server must be booted after the build',
    ]);
    const noBuild = mutatedCi((ci) => dropSteps(jobRecord(ci, UNIT_JOB), BUILD_COMMAND));
    expect(findMcpSmokeProblems(noBuild, ['review'])).toEqual([
      'ci.yml:unit-gates: the review MCP server must be booted after the build',
    ]);
  });

  it('flags a macOS job that no longer boots a server under the alarm wrapper', () => {
    const dropped = mutatedCi((ci) => {
      for (const step of stepsOf(jobRecord(ci, MACOS_JOB))) {
        if (typeof step.run === 'string') {
          step.run = step.run.replace(/perl -e 'alarm 20; exec @ARGV' /g, '');
        }
      }
    });
    expect(findMcpSmokeProblems(dropped, ['review'], MACOS_JOB, MACOS_WRAPPER)).toEqual([
      `ci.yml:${MACOS_JOB}: no step boots the built review MCP server under timeout`,
    ]);
    const noBuild = mutatedCi((ci) => dropSteps(jobRecord(ci, MACOS_JOB), BUILD_COMMAND));
    expect(findMcpSmokeProblems(noBuild, ['review'], MACOS_JOB, MACOS_WRAPPER)).toEqual([
      `ci.yml:${MACOS_JOB}: the review MCP server must be booted after the build`,
    ]);
  });

  it('flags a server directory CI does not know yet', () => {
    expect(findMcpSmokeProblems(CI, [...SERVERS, 'another'])).toEqual([
      'ci.yml:unit-gates: no step boots the built another MCP server under timeout',
    ]);
  });
});

describe('findHygieneProblems — negative controls', () => {
  it('flags pull_request_target, broader permissions and a persisted checkout token', () => {
    const bad: unknown = parseYamlDocument(`
on:
  pull_request_target: {}
jobs:
  build:
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v7
      - run: echo hi
`);
    expect(findHygieneProblems('f.yml', bad)).toEqual([
      'f.yml: must not use pull_request_target',
      'f.yml:build: permissions must be exactly contents: read',
      'f.yml:build: actions/checkout must set persist-credentials: false',
    ]);
  });

  it('flags a job with no permissions block and ignores a non-mapping job', () => {
    const bad: unknown = parseYamlDocument(`
on:
  push: {}
jobs:
  build:
    steps: []
  odd: 3
`);
    expect(findHygieneProblems('f.yml', bad)).toEqual([
      'f.yml:build: permissions must be exactly contents: read',
    ]);
  });
});
