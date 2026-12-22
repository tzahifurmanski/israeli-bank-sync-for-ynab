import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYamlDocument } from 'yaml';
import { isRecord } from '../credentials/op-exec.js';

/**
 * Workflow-integrity guards (DECISIONS #112).
 *
 * The agent-running workflow (`claude-code-review.yml`; the `@claude` mention workflow
 * `claude.yml` was deleted in DECISIONS #112) runs an autonomous agent with real GitHub write
 * scopes and network access, over PR text an attacker can influence. Three properties keep a
 * hang or a prompt-injected agent from doing real damage, and this suite pins all three so a
 * future edit to that file (or a newly added workflow) can't silently drop one:
 *   1. every job caps `timeout-minutes` — DECISIONS #30 measured one 5.1h hung review run
 *      as 73% of that workflow's entire billed spend, because the job had no cap and so
 *      inherited GitHub's 6-hour default;
 *   2. every `anthropics/claude-code-action` step carries a `--disallowedTools` deny list
 *      covering outbound network egress (`curl`/`wget`/`nc`, `WebFetch`, `WebSearch`) —
 *      DECISIONS #39's fix for `claude-review` plus the security review that added the
 *      deny half (deny beats allow from any settings scope, including a committed
 *      `.claude/settings.json` the workflow-integrity check can't see);
 *   3. any job running such a step checks out the repo with `persist-credentials: false` —
 *      this keeps the CHECKOUT's own `GITHUB_TOKEN` extraheader out of `.git/config`; it does
 *      NOT keep every token out of the agent's reach, since `claude-code-action` writes ITS
 *      OWN token into `origin`'s remote URL in `.git/config` UNCONDITIONALLY, at SETUP,
 *      before the agent runs, in ANY job running the action — not only a job that ends up
 *      pushing, and regardless of the job's own `permissions:` block. With no `github_token`
 *      input, that token is a Claude GitHub App installation token whose scope the action
 *      requests ITSELF from `additional_permissions` (vendor `src/github/token.ts:69-140`),
 *      not from the job's declared permissions — so it is write-capable the same way whether
 *      the job says `contents: read` or `contents: write` (DECISIONS #41).
 *   4. `claude-code-review.yml`'s agent step actually posts what it finds, not just computes
 *      it: its `prompt` must carry a `--comment` token (else the plugin's own command stops
 *      before posting anything — DECISIONS #39, the first 150 runs), and its `claude_args`'s
 *      `--allowedTools` must name `mcp__github_inline_comment__create_inline_comment` (the
 *      action only starts that MCP server when allowedTools names it, and every FINDING is
 *      posted through it — a clean PR still comments via `gh pr comment`, so dropping the
 *      tool silences only the findings path, which is the one that matters). Scoped to that
 *      one file. That file has two agent steps: the `--comment` rule and `--model opus` apply
 *      to the `/code-review` plugin step (prompt's first line is the slash command), which
 *      must exist; the inline-comment tool applies to both. `--model opus` because on the
 *      default model the plugin's main agent skipped its review agents (DECISIONS #51).
 *   5. every such step sets `env: CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'` — the action runs
 *      Claude in print mode, which ends when the main agent ends its turn; a subagent launched
 *      in the BACKGROUND is then never read, so the agent says "I'll wait for the agents" and
 *      exits green having posted nothing (DECISIONS #49).
 *   6. no such step sets `show_full_output: true`. It prints the agent's whole transcript to
 *      the run log, and masking covers only literal secret values (a security review found this;
 *      it also found the causes of the silent reviews). To diagnose again, turn it on in a short-lived PR and
 *      relax this rule there, deliberately.
 *
 * Rules for a public repository (DECISIONS #112), where strangers can open PRs from forks,
 * open issues and comment:
 *   7. `claude.yml` stays deleted, and `claude-code-review.yml` is the only workflow that runs
 *      an agent. A new agent workflow needs a decision first.
 *   8. the review job's `if:` is a plain `&&` of its three conditions: same-repository head
 *      (a fork PR gets no secret, so it is skipped and a maintainer reviews it), not
 *      Dependabot, not a draft.
 *   9. every `uses:` is pinned to a 40-hex commit SHA with the release it came from in a
 *      trailing comment (`@<sha> # v1.2.3`), the form Dependabot's `github-actions` updates.
 *      Local `./` actions are exempt.
 *  10. no workflow listens to an event that runs in this repository's context, with its
 *      secrets, when anyone can cause it: `pull_request_target`, `workflow_run`,
 *      `issue_comment`, `issues`, `discussion`, `discussion_comment`.
 *  11. the review job's first step records whether the review token is set, reading only that
 *      through `env` (a job-level `if:` cannot read `secrets`), and every later step runs only
 *      when it is. A repository without the secret, such as a fork running its own pull
 *      requests, then ends the job green with a notice instead of failing (DECISIONS #142).
 *
 * And one about what the review reads:
 *  12. both review prompts say that the root `AGENTS.md`, `CLAUDE.md` and `.claude/` in the
 *      workspace are main's copies and that `gh pr diff`, never `git diff`, shows the change.
 *      The action restores those files from main, so a diff of the working tree shows a pull
 *      request's additions to them as removals. Each run also rebuilds `.claude-pr/` from the
 *      workspace, so it holds the pull request's versions only in the first agent step and
 *      main's in every later one; each prompt must say which.
 *
 * Pure fs + `yaml`, no GitHub Actions schema library involved (none of this project's
 * existing dependencies parse workflow YAML). Run via
 * `npm run test:sync -- src/ci/workflow-guards.test.ts`.
 */

const WORKFLOWS_DIR = path.join(process.cwd(), '.github', 'workflows');

/** So this suite can't pass vacuously by enumerating an empty or wrong directory. */
const REQUIRED_WORKFLOW_FILES = ['ci.yml', 'codeql.yml', 'claude-code-review.yml'] as const;

/** Deleted on purpose (DECISIONS #112): restoring one needs a decision — module doc, point 7. */
const RETIRED_WORKFLOW_FILES = ['claude.yml', 'claude.yaml'] as const;

/** The only workflows allowed to run claude-code-action — module doc, point 7. Literal, not
 *  derived: deriving it from detection would miss both a deleted step and a new workflow. */
const AGENT_WORKFLOW_FILES = ['claude-code-review.yml'] as const;

const REVIEW_FILE = 'claude-code-review.yml';
const REVIEW_JOB = 'claude-review';

/** The fork-PR condition the review job must keep — module doc, point 8. */
const SAME_REPO_CONDITION = 'github.event.pull_request.head.repo.full_name == github.repository';

/** Every condition of the review job's `if:` — module doc, point 8. */
const REQUIRED_REVIEW_CONDITIONS = [
  "github.event.pull_request.user.login != 'dependabot[bot]'",
  'github.event.pull_request.draft == false',
  SAME_REPO_CONDITION,
] as const;

/** The review job's first step, and the condition every later step must carry — point 11. */
const TOKEN_STEP_ID = 'token-check';
const TOKEN_GATE = "steps.token-check.outputs.configured == 'true'";
const TOKEN_SECRET = 'secrets.CLAUDE_CODE_OAUTH_TOKEN';

/** The paragraph of a review prompt that point 12 pins, and the sentences it must hold. */
const RESTORED_NOTE_START = 'Restored-files note';
const RESTORED_NOTE_SENTENCES = [
  "the root `AGENTS.md` and `CLAUDE.md` and everything under `.claude/` in this workspace are main's copies",
  'The change under review is only what `gh pr diff` shows.',
  'Never use `git diff`, `git status` or any other comparison with the working tree',
] as const;
const PR_COPIES_SENTENCE = "The pull request's versions of these files are in `.claude-pr/`";
const MAIN_COPIES_SENTENCE = "`.claude-pr/` holds main's copies here too";

/** Events that run with this repository's secrets when anyone can cause them in a public
 *  repository — module doc, point 10. */
const FORBIDDEN_TRIGGERS = [
  'pull_request_target',
  'workflow_run',
  'issue_comment',
  'issues',
  'discussion',
  'discussion_comment',
] as const;

/** Mirrors the review workflow's `--disallowedTools` line — see the module doc, point 2. */
const REQUIRED_DENY_TOOLS = [
  'Bash(curl:*)',
  'Bash(wget:*)',
  'Bash(nc:*)',
  'WebFetch',
  'WebSearch',
] as const;

/** Files whose claude-code-action step must post its findings, not just compute them — see
 *  the module doc, point 4. */
const REQUIRED_COMMENT_FILES: readonly string[] = [REVIEW_FILE];

/** The MCP tool every posted FINDING goes through in `claude-code-review.yml` — see the
 *  module doc, point 4. */
const REQUIRED_INLINE_COMMENT_TOOL = 'mcp__github_inline_comment__create_inline_comment';

/** Must be '1' in every claude-code-action step's `env:` — see the module doc, point 5. */
const FOREGROUND_ENV_VAR = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';

type JsonRecord = Record<string, unknown>;

/** Parses one workflow file's YAML text. Mirrors `readConfigJson`'s `unknown`-return shape
 *  (`src/sync/test-support/config-files.ts`): the `yaml` package's `parse` is typed `any`,
 *  and a declared `unknown` return is the one shape `no-unsafe-return` treats as a safe
 *  place for that `any` to land — every caller must narrow before use. */
function parseWorkflow(text: string): unknown {
  return parseYamlDocument(text);
}

function stepsOf(job: JsonRecord): JsonRecord[] {
  return Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
}

function stepWith(step: JsonRecord): JsonRecord {
  return isRecord(step.with) ? step.with : {};
}

function usesStartsWith(step: JsonRecord, prefix: string): boolean {
  return typeof step.uses === 'string' && step.uses.startsWith(prefix);
}

/** Matches `anthropics/claude-code-action` and `anthropics/claude-code-base-action`,
 *  case-insensitively — the two vendor action names this suite treats as "runs an agent". */
const CLAUDE_CODE_ACTION_RE = /claude-code-(base-)?action/i;

function usesClaudeCodeAction(step: JsonRecord): boolean {
  return typeof step.uses === 'string' && CLAUDE_CODE_ACTION_RE.test(step.uses);
}

/** True when any job in `parsed` has a step matching {@link usesClaudeCodeAction} — used
 *  to guard against the agent step being removed from a workflow entirely, a case the
 *  per-job checks below can't catch (a job with zero `claudeSteps` raises zero problems). */
function hasAgentStep(parsed: unknown): boolean {
  if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
    return false;
  }
  return Object.values(parsed.jobs).some(
    (rawJob) => isRecord(rawJob) && stepsOf(rawJob).some(usesClaudeCodeAction)
  );
}

/** Quote-aware whitespace tokenizer for a `claude_args:` block scalar: splits on runs of
 *  whitespace, treating a `"..."`/`'...'` span as one token with its quotes stripped. Good
 *  enough for `--flag value` and `--flag "a,b,c"`; not a full shell parser (no escapes). */
function tokenizeArgs(text: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    // One of the three alternatives always matches (the regex has no empty branch); the
    // `?? ''` is only to satisfy noUncheckedIndexedAccess, never actually reached.
    const token = match[1] ?? match[2] ?? match[3] ?? '';
    tokens.push(token);
  }
  return tokens;
}

/** Every tool name named on `flagName` (e.g. `--disallowedTools`/`--allowedTools`) in
 *  `claude_args`, across possibly repeated occurrences of the flag — e.g.
 *  `--disallowedTools "a,b"` and `--disallowedTools a,b` both yield `{a, b}`. Deliberately
 *  NOT a whole-string `includes` scan: a tool named only on the OTHER flag (or anywhere else
 *  in the block) would satisfy a naive substring check without actually being covered by
 *  THIS one — e.g. a tool named only on `--disallowedTools` must not satisfy an
 *  `--allowedTools` requirement, and vice versa. */
function parseToolFlag(argsText: string, flagName: string): Set<string> {
  const tokens = tokenizeArgs(argsText);
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== flagName) {
      continue;
    }
    const value = tokens[i + 1];
    i += 1; // consume the value token so it's never re-scanned as its own flag
    if (typeof value !== 'string') {
      continue;
    }
    for (const part of value.split(/[,\s]+/)) {
      if (part.length > 0) {
        names.add(part);
      }
    }
  }
  return names;
}

/** True when `--comment` is its OWN whitespace-separated token on the prompt's first
 *  non-empty line — the slash-command line, whose trailing words are the command's
 *  arguments. Not a substring scan (`--comments`/`--commentary` don't count), not
 *  quote-stripping (a later paragraph that merely mentions `"--comment"` doesn't count),
 *  and not the whole prompt (the posting note follows the command). See the
 *  module doc, point 4. */
function promptCommandLine(promptText: string): string {
  return (promptText.split('\n').find((line) => line.trim().length > 0) ?? '').trim();
}

/** The `/code-review` plugin step: its prompt's first line is the plugin's slash command.
 *  The free-form broad-review step beside it is not one. */
function isPluginReviewStep(promptText: string): boolean {
  return promptCommandLine(promptText).startsWith('/code-review:');
}

function hasCommentFlag(promptText: string): boolean {
  return promptCommandLine(promptText).split(/\s+/).includes('--comment');
}

/**
 * Pure checker: no fs, no jest — takes one workflow's file name (for problem-text labels
 * only, never read from disk here) plus its already-parsed YAML document, and returns
 * every problem found as a human-readable string. An empty array means the file is clean.
 */
function findWorkflowProblems(fileName: string, parsed: unknown): string[] {
  const problems: string[] = [];

  if (!isRecord(parsed)) {
    return [`${fileName}: workflow root is not a mapping`];
  }

  const jobs = parsed.jobs;
  if (!isRecord(jobs)) {
    return [`${fileName}: no jobs: mapping found`];
  }

  let pluginSteps = 0;
  let lastAgentLabel = fileName;
  for (const [jobName, rawJob] of Object.entries(jobs)) {
    const label = `${fileName}:${jobName}`;

    if (!isRecord(rawJob)) {
      problems.push(`${label}: job is not a mapping`);
      continue;
    }

    const timeoutValue = rawJob['timeout-minutes'];
    const timeoutOk = typeof timeoutValue === 'number' && timeoutValue > 0 && timeoutValue <= 60;
    if (!timeoutOk) {
      problems.push(
        `${label}: timeout-minutes must be a number > 0 and <= 60, got ${JSON.stringify(timeoutValue)}`
      );
    }

    const steps = stepsOf(rawJob);
    const claudeSteps = steps.filter(usesClaudeCodeAction);

    if (claudeSteps.length > 0) {
      lastAgentLabel = label;
    }
    for (const step of claudeSteps) {
      const claudeArgs = stepWith(step).claude_args;
      const argsText = typeof claudeArgs === 'string' ? claudeArgs : '';
      const deniedTools = parseToolFlag(argsText, '--disallowedTools');

      if (deniedTools.size === 0) {
        problems.push(`${label}: claude_args is missing --disallowedTools`);
      } else {
        for (const tool of REQUIRED_DENY_TOOLS) {
          if (!deniedTools.has(tool)) {
            problems.push(`${label}: --disallowedTools is missing ${tool}`);
          }
        }
      }

      const fullOutput = stepWith(step).show_full_output;
      // `true` unquoted parses as a boolean; Actions also accepts the string.
      if (fullOutput === true || fullOutput === 'true') {
        problems.push(`${label}: show_full_output must be absent or false`);
      }

      const env = isRecord(step.env) ? step.env : {};
      if (String(env[FOREGROUND_ENV_VAR]) !== '1') {
        problems.push(`${label}: env.${FOREGROUND_ENV_VAR} must be '1'`);
      }

      if (REQUIRED_COMMENT_FILES.includes(fileName)) {
        const promptValue = stepWith(step).prompt;
        const promptText = typeof promptValue === 'string' ? promptValue : '';
        if (isPluginReviewStep(promptText)) {
          pluginSteps += 1;
          if (!hasCommentFlag(promptText)) {
            problems.push(`${label}: prompt is missing the --comment flag`);
          }
          const modelTokens = tokenizeArgs(argsText);
          const modelIndex = modelTokens.indexOf('--model');
          if (modelIndex === -1 || modelTokens[modelIndex + 1] !== 'opus') {
            problems.push(`${label}: the /code-review step must pass --model opus`);
          }
        }

        const allowedTools = parseToolFlag(argsText, '--allowedTools');
        if (!allowedTools.has(REQUIRED_INLINE_COMMENT_TOOL)) {
          problems.push(`${label}: --allowedTools is missing ${REQUIRED_INLINE_COMMENT_TOOL}`);
        }
      }
    }

    if (claudeSteps.length > 0) {
      const checkoutSteps = steps.filter((step) => usesStartsWith(step, 'actions/checkout'));
      for (const step of checkoutSteps) {
        if (stepWith(step)['persist-credentials'] !== false) {
          problems.push(`${label}: actions/checkout step must set persist-credentials: false`);
        }
      }
    }
  }

  if (REQUIRED_COMMENT_FILES.includes(fileName) && pluginSteps === 0) {
    problems.push(`${lastAgentLabel}: no /code-review plugin step`);
  }

  return problems;
}

/** Drops one `${{ … }}` wrapper and collapses whitespace, so a folded `if:` compares as one line. */
function normalizeExpression(text: string): string {
  return text
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Point 8: the review job's `if:` must be a plain `&&` of {@link REQUIRED_REVIEW_CONDITIONS}.
 * An `||` anywhere could let one branch skip the same-repository check, so it is refused
 * outright rather than parsed.
 */
function findReviewConditionProblems(parsed: unknown): string[] {
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  const job = jobs[REVIEW_JOB];
  if (!isRecord(job)) {
    return [`${REVIEW_FILE}: no ${REVIEW_JOB} job`];
  }
  const label = `${REVIEW_FILE}:${REVIEW_JOB}`;
  const expression = normalizeExpression(typeof job.if === 'string' ? job.if : '');
  if (expression.includes('||')) {
    return [`${label}: if: must be a plain && of conditions, got ${JSON.stringify(expression)}`];
  }
  const conditions = expression.split('&&').map((part) => part.trim());
  return REQUIRED_REVIEW_CONDITIONS.filter((required) => !conditions.includes(required)).map(
    (missing) => `${label}: if: is missing ${missing}`
  );
}

/**
 * Point 11: the review job opens with the token-check step, and every later step is gated on its
 * output. The step reads whether the secret is set (`secrets.X != ''`), never its value, writes
 * both answers to `$GITHUB_OUTPUT` and a notice for the missing case, and runs unconditionally.
 */
function findTokenGateProblems(parsed: unknown): string[] {
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  const job = jobs[REVIEW_JOB];
  if (!isRecord(job)) {
    return [`${REVIEW_FILE}: no ${REVIEW_JOB} job`];
  }
  const label = `${REVIEW_FILE}:${REVIEW_JOB}`;
  const [first, ...rest] = stepsOf(job);
  if (first?.id !== TOKEN_STEP_ID) {
    return [`${label}: the first step must be the ${TOKEN_STEP_ID} step`];
  }
  const problems: string[] = [];
  const envValues = isRecord(first.env) ? Object.values(first.env).map(String) : [];
  const readsWhetherSet = envValues.some((value) => value.includes(`${TOKEN_SECRET} != ''`));
  const readsValue = envValues.some(
    (value) => value.includes(TOKEN_SECRET) && !value.includes(`${TOKEN_SECRET} != ''`)
  );
  if (!readsWhetherSet || readsValue) {
    problems.push(
      `${label}: the ${TOKEN_STEP_ID} step must read only whether ${TOKEN_SECRET} is set, through env`
    );
  }
  const run = typeof first.run === 'string' ? first.run : '';
  for (const needed of ['configured=true', 'configured=false', '$GITHUB_OUTPUT', '::notice::']) {
    if (!run.includes(needed)) {
      problems.push(`${label}: the ${TOKEN_STEP_ID} step must write ${needed}`);
    }
  }
  if (first.if !== undefined || first.uses !== undefined) {
    problems.push(`${label}: the ${TOKEN_STEP_ID} step must be an unconditional run: step`);
  }
  rest.forEach((step, index) => {
    const name = typeof step.name === 'string' ? step.name : `step ${index + 2}`;
    const condition = normalizeExpression(typeof step.if === 'string' ? step.if : '');
    const parts = condition.split('&&').map((part) => part.trim());
    if (condition.includes('||') || !parts.includes(TOKEN_GATE)) {
      problems.push(`${label}: "${name}" must run only when ${TOKEN_GATE}`);
    }
  });
  return problems;
}

/**
 * Point 12: every agent step's prompt explains the files the action restored from main. The
 * first agent step finds the pull request's versions in `.claude-pr/`; a later one finds main's.
 */
function findRestoredFilesNoteProblems(parsed: unknown): string[] {
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  const job = jobs[REVIEW_JOB];
  const agentSteps = isRecord(job) ? stepsOf(job).filter(usesClaudeCodeAction) : [];
  if (agentSteps.length === 0) {
    return [`${REVIEW_FILE}:${REVIEW_JOB}: no agent step`];
  }
  return agentSteps.flatMap((step, index) => {
    const label = `${REVIEW_FILE}:${REVIEW_JOB}: agent step ${index + 1}`;
    const prompt = stepWith(step).prompt;
    const note = (typeof prompt === 'string' ? prompt : '')
      .split('\n')
      .find((line) => line.startsWith(RESTORED_NOTE_START));
    if (note === undefined) {
      return [`${label} has no "${RESTORED_NOTE_START}" paragraph`];
    }
    const [required, refused] =
      index === 0
        ? [PR_COPIES_SENTENCE, MAIN_COPIES_SENTENCE]
        : [MAIN_COPIES_SENTENCE, PR_COPIES_SENTENCE];
    return [
      ...[...RESTORED_NOTE_SENTENCES, required]
        .filter((sentence) => !note.includes(sentence))
        .map((sentence) => `${label}: the note does not say "${sentence}"`),
      ...(note.includes(refused) ? [`${label}: the note wrongly says "${refused}"`] : []),
    ];
  });
}

/** A pinned action: `owner/repo[/path]@<40-hex commit>`. */
const SHA_PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
/** The trailing comment naming the release the SHA was taken from, e.g. `# v7.0.1`. */
const VERSION_COMMENT = /^#\s*v?\d+\.\d+\.\d+\S*\s*$/;
/** One `uses:` line: an optional list dash, the key, a possibly quoted value, then the rest. */
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))\s*(.*)$/;

/** Every `uses:` value in a parsed workflow: each job's own (a reusable workflow) and each step's. */
function parsedUses(parsed: unknown): string[] {
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? Object.values(parsed.jobs) : [];
  return jobs
    .filter(isRecord)
    .flatMap((job) => [
      ...(typeof job.uses === 'string' ? [job.uses] : []),
      ...stepsOf(job).flatMap((step) => (typeof step.uses === 'string' ? [step.uses] : [])),
    ]);
}

/**
 * Point 9. The comment is not in the parsed YAML, so the raw text is read line by line; the
 * parsed `uses:` count must match the lines found, so a `uses:` written in flow style (where
 * this line scan can't see it) fails instead of slipping through.
 */
function findPinProblems(fileName: string, text: string, parsed: unknown): string[] {
  const problems: string[] = [];
  let found = 0;
  text.split('\n').forEach((line, index) => {
    const match = USES_LINE.exec(line);
    if (match === null) {
      return;
    }
    found += 1;
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    const rest = match[4] ?? '';
    const label = `${fileName}:${index + 1}`;
    if (value.startsWith('./')) {
      return;
    }
    if (!SHA_PINNED_USES.test(value)) {
      problems.push(`${label}: ${value} must be pinned to a full 40-hex commit SHA`);
    } else if (!VERSION_COMMENT.test(rest)) {
      problems.push(`${label}: ${value} needs a trailing version comment, e.g. # v1.2.3`);
    }
  });
  const expected = parsedUses(parsed).length;
  if (found !== expected) {
    problems.push(
      `${fileName}: ${expected} uses: in the parsed workflow but ${found} uses: lines; write each on its own line`
    );
  }
  return problems;
}

/** The events a workflow's `on:` names, in any of its three shapes (string, list, mapping). */
function triggerNames(parsed: unknown): string[] {
  const on = isRecord(parsed) ? parsed.on : undefined;
  if (typeof on === 'string') {
    return [on];
  }
  if (Array.isArray(on)) {
    return on.filter((name): name is string => typeof name === 'string');
  }
  return isRecord(on) ? Object.keys(on) : [];
}

/** Point 10. */
function findTriggerSafetyProblems(fileName: string, parsed: unknown): string[] {
  const forbidden: readonly string[] = FORBIDDEN_TRIGGERS;
  return triggerNames(parsed)
    .filter((name) => forbidden.includes(name))
    .map(
      (name) =>
        `${fileName}: must not trigger on ${name} (it runs with this repository's secrets on an event anyone can cause)`
    );
}

describe('workflow guards (.github/workflows/**)', () => {
  // Read + parse each workflow once; every test below reads from these maps.
  const texts = new Map<string, string>(
    fs
      .readdirSync(WORKFLOWS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .map((fileName) => [fileName, fs.readFileSync(path.join(WORKFLOWS_DIR, fileName), 'utf8')])
  );
  const workflows = new Map<string, unknown>(
    [...texts].map(([fileName, text]) => [fileName, parseWorkflow(text)])
  );

  it('enumerates every workflow file, including the ones this suite pins', () => {
    // Guards against an empty/wrong WORKFLOWS_DIR making the rest of this suite pass
    // vacuously (no files → no problems either).
    for (const required of REQUIRED_WORKFLOW_FILES) {
      expect([...workflows.keys()]).toContain(required);
    }
  });

  it('every real workflow passes every guard', () => {
    const problems = [...workflows].flatMap(([fileName, parsed]) =>
      findWorkflowProblems(fileName, parsed)
    );

    expect(problems).toEqual([]);
  });

  it('ci.yml keeps its six jobs, all but changes with a pinned setup-node (DECISIONS #146, #165)', () => {
    const ci = workflows.get('ci.yml');
    const jobs = isRecord(ci) && isRecord(ci.jobs) ? ci.jobs : {};
    expect(Object.keys(jobs).sort()).toEqual(
      ['changes', 'e2e', 'unit-gates', 'unit-macos', 'unit-node22', 'unit-utc'].sort()
    );
    for (const [name, job] of Object.entries(jobs)) {
      const setups = isRecord(job)
        ? stepsOf(job).filter((s) => String(s.uses).startsWith('actions/setup-node@'))
        : [];
      if (name === 'changes') {
        // It installs nothing: every other job waits for it, so it must stay short.
        expect(setups).toEqual([]);
        continue;
      }
      expect(setups).toHaveLength(1);
      expect(String(setups[0]?.uses)).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
    }
  });

  it('keeps the @claude mention workflow deleted (DECISIONS #112)', () => {
    // It never ran a real job, had no author filter, and in a public repository anyone could
    // start it with a comment. Bringing it back is a decision, not an edit.
    for (const retired of RETIRED_WORKFLOW_FILES) {
      expect(fs.existsSync(path.join(WORKFLOWS_DIR, retired))).toBe(false);
    }
  });

  it('runs claude-code-action only in the review workflow, which still has its agent step', () => {
    // Equality catches both directions: a deleted agent step (which raises ZERO problems in
    // findWorkflowProblems, since its per-job loop just sees no agent steps) and a new
    // agent-running workflow added without a decision.
    const agentFiles = [...workflows]
      .filter(([, parsed]) => hasAgentStep(parsed))
      .map(([fileName]) => fileName);
    expect(agentFiles).toEqual([...AGENT_WORKFLOW_FILES]);
  });

  it('reviews only same-repository, non-Dependabot, non-draft pull requests', () => {
    expect(findReviewConditionProblems(workflows.get(REVIEW_FILE))).toEqual([]);
  });

  it('ends the review green with a notice when its token is not configured', () => {
    expect(findTokenGateProblems(workflows.get(REVIEW_FILE))).toEqual([]);
  });

  it('tells both review steps which files are main copies, and to read `gh pr diff`', () => {
    expect(findRestoredFilesNoteProblems(workflows.get(REVIEW_FILE))).toEqual([]);
  });

  it('pins every action to a commit SHA with its version in a trailing comment', () => {
    const problems = [...texts].flatMap(([fileName, text]) =>
      findPinProblems(fileName, text, workflows.get(fileName))
    );
    expect(problems).toEqual([]);
    // Not vacuous: the review workflow alone has three pinned actions.
    expect(parsedUses(workflows.get(REVIEW_FILE)).length).toBeGreaterThanOrEqual(3);
  });

  it('listens to no event that runs with secrets when anyone can cause it', () => {
    const problems = [...workflows].flatMap(([fileName, parsed]) =>
      findTriggerSafetyProblems(fileName, parsed)
    );
    expect(problems).toEqual([]);
  });
});

describe('public-repository guards — negative controls (module doc, points 8 to 10)', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const GOOD_IF = REQUIRED_REVIEW_CONDITIONS.join(' && ');

  function reviewJobWithIf(condition: string): unknown {
    return parseWorkflow(`
jobs:
  ${REVIEW_JOB}:
    if: ${condition}
    steps: []
`);
  }

  it('accepts the three conditions, in any order, plain, folded or wrapped in ${{ }}', () => {
    expect(findReviewConditionProblems(reviewJobWithIf(GOOD_IF))).toEqual([]);
    const reversed = [...REQUIRED_REVIEW_CONDITIONS].reverse().join(' && ');
    expect(findReviewConditionProblems(reviewJobWithIf(reversed))).toEqual([]);
    expect(findReviewConditionProblems(reviewJobWithIf(`\${{ ${GOOD_IF} }}`))).toEqual([]);
    const folded = parseWorkflow(`
jobs:
  ${REVIEW_JOB}:
    if: >-
      ${REQUIRED_REVIEW_CONDITIONS.join(' &&\n      ')}
    steps: []
`);
    expect(findReviewConditionProblems(folded)).toEqual([]);
  });

  it.each(REQUIRED_REVIEW_CONDITIONS)('flags an if: without %s', (dropped) => {
    const condition = REQUIRED_REVIEW_CONDITIONS.filter((c) => c !== dropped).join(' && ');
    expect(findReviewConditionProblems(reviewJobWithIf(condition))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: if: is missing ${dropped}`,
    ]);
  });

  it('flags a same-repository check that an || can bypass, and a missing job or if:', () => {
    const bypass = `${GOOD_IF} || github.event_name == 'pull_request'`;
    expect(findReviewConditionProblems(reviewJobWithIf(bypass))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: if: must be a plain && of conditions, got ${JSON.stringify(bypass)}`,
    ]);
    expect(findReviewConditionProblems(parseWorkflow('jobs:\n  other:\n    steps: []\n'))).toEqual([
      `${REVIEW_FILE}: no ${REVIEW_JOB} job`,
    ]);
    expect(
      findReviewConditionProblems(parseWorkflow(`jobs:\n  ${REVIEW_JOB}:\n    steps: []\n`))
    ).toEqual(
      REQUIRED_REVIEW_CONDITIONS.map((c) => `${REVIEW_FILE}:${REVIEW_JOB}: if: is missing ${c}`)
    );
  });

  /** A review job whose steps are the given YAML step blocks, in order. */
  function reviewJobWithSteps(...blocks: string[]): unknown {
    return parseWorkflow(`jobs:\n  ${REVIEW_JOB}:\n    steps:\n${blocks.join('\n')}\n`);
  }
  const TOKEN_STEP = `      - name: Check for the review token
        id: ${TOKEN_STEP_ID}
        env:
          TOKEN_CONFIGURED: \${{ ${TOKEN_SECRET} != '' }}
        run: |
          if [ "$TOKEN_CONFIGURED" = "true" ]; then
            echo "configured=true" >> "$GITHUB_OUTPUT"
          else
            echo "configured=false" >> "$GITHUB_OUTPUT"
            echo "::notice::not configured"
          fi`;
  const gatedStep = (name: string, condition = TOKEN_GATE): string =>
    `      - name: ${name}\n        if: ${condition}\n        run: echo ${name}`;

  it('accepts a token-check first step and later steps gated on it, alone or with more', () => {
    expect(
      findTokenGateProblems(
        reviewJobWithSteps(
          TOKEN_STEP,
          gatedStep('Review'),
          gatedStep('Broad', `${TOKEN_GATE} && steps.broad-check.outputs.count == '0'`)
        )
      )
    ).toEqual([]);
  });

  it('flags a review job whose first step is not the token check, or that has none', () => {
    expect(findTokenGateProblems(reviewJobWithSteps(gatedStep('Review'), TOKEN_STEP))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: the first step must be the ${TOKEN_STEP_ID} step`,
    ]);
    expect(findTokenGateProblems(reviewJobWithSteps(gatedStep('Review')))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: the first step must be the ${TOKEN_STEP_ID} step`,
    ]);
    expect(findTokenGateProblems(parseWorkflow('jobs:\n  other:\n    steps: []\n'))).toEqual([
      `${REVIEW_FILE}: no ${REVIEW_JOB} job`,
    ]);
  });

  it('flags a later step that runs without the gate, or behind a gate an || can bypass', () => {
    const ungated = '      - name: Review\n        run: echo review';
    expect(findTokenGateProblems(reviewJobWithSteps(TOKEN_STEP, ungated))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: "Review" must run only when ${TOKEN_GATE}`,
    ]);
    expect(
      findTokenGateProblems(
        reviewJobWithSteps(TOKEN_STEP, gatedStep('Review', `${TOKEN_GATE} || always()`))
      )
    ).toEqual([`${REVIEW_FILE}:${REVIEW_JOB}: "Review" must run only when ${TOKEN_GATE}`]);
  });

  it('flags a token step that reads the secret itself, or writes no notice', () => {
    const readsValue = TOKEN_STEP.replace(
      `\${{ ${TOKEN_SECRET} != '' }}`,
      `\${{ ${TOKEN_SECRET} }}`
    );
    expect(findTokenGateProblems(reviewJobWithSteps(readsValue, gatedStep('Review')))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: the ${TOKEN_STEP_ID} step must read only whether ${TOKEN_SECRET} is set, through env`,
    ]);
    const silent = TOKEN_STEP.replace('            echo "::notice::not configured"\n', '');
    expect(findTokenGateProblems(reviewJobWithSteps(silent, gatedStep('Review')))).toEqual([
      `${REVIEW_FILE}:${REVIEW_JOB}: the ${TOKEN_STEP_ID} step must write ::notice::`,
    ]);
  });

  function steps(...lines: string[]): string {
    return `jobs:\n  build:\n    steps:\n${lines.join('\n')}\n`;
  }
  function pinProblems(text: string): string[] {
    return findPinProblems('f.yml', text, parseWorkflow(text));
  }

  it('accepts SHA pins with a version comment, quoted values and local actions', () => {
    const text = steps(
      `      - uses: actions/checkout@${SHA} # v7.0.1`,
      `      - name: x\n        uses: 'owner/repo/sub@${SHA}' #v1.2.3`,
      '      - uses: ./.github/actions/local'
    );
    expect(pinProblems(text)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a major tag', 'actions/checkout@v7 # v7.0.1', 'must be pinned to a full 40-hex commit SHA'],
    ['a full release tag', 'actions/checkout@v7.0.1', 'must be pinned to a full 40-hex commit SHA'],
    ['a branch', 'actions/checkout@main', 'must be pinned to a full 40-hex commit SHA'],
    [
      'a short SHA',
      'actions/checkout@3d3c42e # v7.0.1',
      'must be pinned to a full 40-hex commit SHA',
    ],
    ['a Docker image', 'docker://alpine:3.20', 'must be pinned to a full 40-hex commit SHA'],
    ['a SHA with no comment', `actions/checkout@${SHA}`, 'needs a trailing version comment'],
    [
      'a SHA with a non-version comment',
      `actions/checkout@${SHA} # pinned`,
      'needs a trailing version comment',
    ],
    [
      'a SHA with a major-only comment',
      `actions/checkout@${SHA} # v7`,
      'needs a trailing version comment',
    ],
  ])('flags %s', (_name, uses, message) => {
    expect(pinProblems(steps(`      - uses: ${uses}`))).toEqual([
      expect.stringMatching(new RegExp(`^f\\.yml:4: .*${message}`)),
    ]);
  });

  it('flags a job-level reusable workflow on a tag, and a uses: the line scan cannot see', () => {
    const reusable = 'jobs:\n  call:\n    uses: owner/repo/.github/workflows/x.yml@v1\n';
    expect(pinProblems(reusable)).toEqual([
      'f.yml:3: owner/repo/.github/workflows/x.yml@v1 must be pinned to a full 40-hex commit SHA',
    ]);
    const flow = `jobs:\n  build:\n    steps:\n      - { uses: actions/checkout@v7 }\n`;
    expect(pinProblems(flow)).toEqual([
      'f.yml: 1 uses: in the parsed workflow but 0 uses: lines; write each on its own line',
    ]);
  });

  it.each(FORBIDDEN_TRIGGERS)(
    'flags a workflow triggered by %s, in every shape of on:',
    (event) => {
      const expected = [
        `f.yml: must not trigger on ${event} (it runs with this repository's secrets on an event anyone can cause)`,
      ];
      expect(findTriggerSafetyProblems('f.yml', parseWorkflow(`on: ${event}\njobs: {}\n`))).toEqual(
        expected
      );
      expect(
        findTriggerSafetyProblems('f.yml', parseWorkflow(`on: [push, ${event}]\njobs: {}\n`))
      ).toEqual(expected);
      expect(
        findTriggerSafetyProblems(
          'f.yml',
          parseWorkflow(`on:\n  pull_request:\n  ${event}:\n    types: [created]\njobs: {}\n`)
        )
      ).toEqual(expected);
    }
  );

  it('accepts pull_request, push and workflow_dispatch', () => {
    const ok = parseWorkflow('on:\n  pull_request:\n  push:\n  workflow_dispatch:\njobs: {}\n');
    expect(findTriggerSafetyProblems('f.yml', ok)).toEqual([]);
  });
});

const FULL_DENY_ARGS =
  '--disallowedTools "Bash(curl:*),Bash(wget:*),Bash(nc:*),WebFetch,WebSearch"';
const ECHO_STEP = '      - run: echo hi';
const TEN_MINUTES = '    timeout-minutes: 10';

/** A workflow with one job `name`, its `timeout-minutes` line (or '') and its step lines. */
function fixture(name: string, timeoutLine: string, steps: string): string {
  return `
jobs:
  ${name}:
${timeoutLine}
    steps:
${steps}
`;
}

const FOREGROUND_ENV = `        env:
          ${FOREGROUND_ENV_VAR}: '1'
`;

/** A claude-code-action step whose `claude_args` is `args`, optionally with a block-scalar
 *  `prompt:` (possibly multi-line — `claude-code-review.yml`'s own shape).
 *  Carries the foreground-agents `env:` (point 5) unless `envLines` overrides it. */
function agentStep(args: string, prompt?: string, envLines: string = FOREGROUND_ENV): string {
  const promptLines =
    prompt === undefined
      ? ''
      : `          prompt: |\n${prompt
          .split('\n')
          .map((line) => (line.length > 0 ? `            ${line}` : ''))
          .join('\n')}\n`;
  return `      - uses: anthropics/claude-code-action@v1
${envLines}        with:
${promptLines}          claude_args: |
            ${args}`;
}

const CHECKOUT_STEP = `      - uses: actions/checkout@v7
        with:
          persist-credentials: false`;

/** A clean `claude-review` job (timeout + checkout) whose agent step has `prompt` + `args`. */
function reviewFixture(prompt: string, args: string): string {
  return fixture('claude-review', TEN_MINUTES, `${CHECKOUT_STEP}\n${agentStep(args, prompt)}`);
}

const VALID_REVIEW_PROMPT = '/code-review:code-review owner/repo/pull/1 --comment';
const FULL_REVIEW_ARGS =
  `--model opus --allowedTools "${REQUIRED_INLINE_COMMENT_TOOL},Bash(gh pr comment:*)" ` +
  FULL_DENY_ARGS;

describe('findWorkflowProblems — negative controls', () => {
  // Each fixture violates exactly ONE rule (the last violates none), so the checker can't
  // be a no-op that always returns []: every case must produce the exact literal problems.
  it.each<[string, string, string[]]>([
    [
      'flags a job with no timeout-minutes',
      fixture('build', '', ECHO_STEP),
      ['f.yml:build: timeout-minutes must be a number > 0 and <= 60, got undefined'],
    ],
    [
      'flags a job whose timeout-minutes is above the 60-minute bound',
      fixture('build', '    timeout-minutes: 90', ECHO_STEP),
      ['f.yml:build: timeout-minutes must be a number > 0 and <= 60, got 90'],
    ],
    [
      'flags a job whose timeout-minutes is 0',
      fixture('build', '    timeout-minutes: 0', ECHO_STEP),
      ['f.yml:build: timeout-minutes must be a number > 0 and <= 60, got 0'],
    ],
    [
      'flags a claude-code-action step with no deny list',
      fixture('claude', TEN_MINUTES, agentStep('--allowedTools "Bash(gh pr comment:*)"')),
      ['f.yml:claude: claude_args is missing --disallowedTools'],
    ],
    [
      'flags a --disallowedTools that omits one required tool',
      fixture(
        'claude',
        TEN_MINUTES,
        agentStep('--disallowedTools "Bash(curl:*),Bash(wget:*),Bash(nc:*),WebFetch"')
      ),
      ['f.yml:claude: --disallowedTools is missing WebSearch'],
    ],
    [
      // Bash(curl:*) appears verbatim in the args text (inside --allowedTools) but NOT in
      // --disallowedTools's own value — a naive `argsText.includes(tool)` scan would miss it.
      'does not let a tool named only on --allowedTools satisfy the deny check',
      fixture(
        'claude',
        TEN_MINUTES,
        agentStep(
          '--allowedTools "Bash(curl:*)" --disallowedTools "Bash(wget:*),Bash(nc:*),WebFetch,WebSearch"'
        )
      ),
      ['f.yml:claude: --disallowedTools is missing Bash(curl:*)'],
    ],
    [
      'flags a checkout without persist-credentials: false in a job with an agent step',
      fixture(
        'claude',
        TEN_MINUTES,
        `      - uses: actions/checkout@v7\n${agentStep(FULL_DENY_ARGS)}`
      ),
      ['f.yml:claude: actions/checkout step must set persist-credentials: false'],
    ],
    [
      'flags a claude-code-action step with no env: at all',
      fixture(
        'claude',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(FULL_DENY_ARGS, undefined, '')}`
      ),
      [`f.yml:claude: env.${FOREGROUND_ENV_VAR} must be '1'`],
    ],
    [
      // Set, but to the value that keeps background agents ON — only '1' disables them.
      'flags a foreground env var set to anything but 1',
      fixture(
        'claude',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(
          FULL_DENY_ARGS,
          undefined,
          `        env:\n          ${FOREGROUND_ENV_VAR}: '0'\n`
        )}`
      ),
      [`f.yml:claude: env.${FOREGROUND_ENV_VAR} must be '1'`],
    ],
    [
      // Unquoted YAML `1` parses as a number; Actions passes every env value as a string, so
      // it reaches Claude as "1" all the same and must not be flagged.
      'accepts an unquoted numeric 1',
      fixture(
        'claude',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(
          FULL_DENY_ARGS,
          undefined,
          `        env:\n          ${FOREGROUND_ENV_VAR}: 1\n`
        )}`
      ),
      [],
    ],
    [
      // Prints the agent's whole transcript to the run log; masking covers only literal secret
      // values (found in a security review). Allowed only as a deliberate, temporary diagnostic.
      'flags a claude-code-action step with show_full_output: true',
      fixture(
        'claude',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(FULL_DENY_ARGS)}\n          show_full_output: true`
      ),
      ['f.yml:claude: show_full_output must be absent or false'],
    ],
    [
      'accepts show_full_output: false',
      fixture(
        'claude',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(FULL_DENY_ARGS)}\n          show_full_output: false`
      ),
      [],
    ],
    [
      'is clean on a fixture that satisfies all three rules',
      fixture(
        'claude',
        TEN_MINUTES,
        `      - uses: actions/checkout@v7
        with:
          persist-credentials: false
${agentStep(FULL_DENY_ARGS)}`
      ),
      [],
    ],
  ])('%s', (_title, yaml, expected) => {
    expect(findWorkflowProblems('f.yml', parseWorkflow(yaml))).toEqual(expected);
  });
});

describe('findWorkflowProblems — review-comment guard (module doc, point 4)', () => {
  // Scoped to fileName 'claude-code-review.yml' — REQUIRED_COMMENT_FILES gates this check on
  // that literal file name, so every case below must pass it to exercise the guard at all.
  // Each fixture is otherwise fully clean (deny list, timeout, checkout) and violates exactly
  // ONE of the two review-specific properties, so a passing case proves the guard fired for
  // the right reason, not as a side effect of some other rule.
  it.each<[string, string, string[]]>([
    [
      'flags a prompt with no --comment flag',
      reviewFixture('/code-review:code-review owner/repo/pull/1', FULL_REVIEW_ARGS),
      ['claude-code-review.yml:claude-review: prompt is missing the --comment flag'],
    ],
    [
      // The prompt ends in --comments, not --comment — a naive `includes('--comment')` scan
      // would be fooled by this (it's a substring of --comments); the tokenized check must not.
      'does not let a --comments suffix satisfy the --comment check',
      reviewFixture('/code-review:code-review owner/repo/pull/1 --comments', FULL_REVIEW_ARGS),
      ['claude-code-review.yml:claude-review: prompt is missing the --comment flag'],
    ],
    [
      // The flag must be on the slash-command line itself. A later paragraph that merely
      // MENTIONS it, quoted, must not satisfy the guard: tokenizeArgs strips quotes, so a
      // whole-prompt scan would read `"--comment"` here as the flag.
      'does not let a quoted --comment in a later paragraph satisfy the check',
      reviewFixture(
        '/code-review:code-review owner/repo/pull/1\n\nNote: the "--comment" flag controls posting.',
        FULL_REVIEW_ARGS
      ),
      ['claude-code-review.yml:claude-review: prompt is missing the --comment flag'],
    ],
    [
      'accepts a multi-line prompt whose first line carries --comment',
      reviewFixture(
        `${VALID_REVIEW_PROMPT}\n\nPosting note: use a quoted heredoc, e.g. \`$(cat <<'EOF'\`.`,
        FULL_REVIEW_ARGS
      ),
      [],
    ],
    [
      'flags an --allowedTools with no inline-comment MCP tool',
      reviewFixture(
        VALID_REVIEW_PROMPT,
        `--model opus --allowedTools "Bash(gh pr comment:*)" ${FULL_DENY_ARGS}`
      ),
      [
        `claude-code-review.yml:claude-review: --allowedTools is missing ${REQUIRED_INLINE_COMMENT_TOOL}`,
      ],
    ],
    [
      // The tool name appears verbatim in the args text (on --disallowedTools) but NOT on
      // --allowedTools's own value — a naive `argsText.includes(tool)` scan would miss this.
      'does not let the inline-comment tool named only on --disallowedTools satisfy the check',
      reviewFixture(
        VALID_REVIEW_PROMPT,
        `--model opus --allowedTools "Bash(gh pr comment:*)" --disallowedTools "Bash(curl:*),Bash(wget:*),Bash(nc:*),WebFetch,WebSearch,${REQUIRED_INLINE_COMMENT_TOOL}"`
      ),
      [
        `claude-code-review.yml:claude-review: --allowedTools is missing ${REQUIRED_INLINE_COMMENT_TOOL}`,
      ],
    ],
    [
      // The main agent's model decides whether the plugin's steps are followed: on the
      // default (Sonnet) it skipped steps 2-6 on most runs (DECISIONS #51).
      'flags a plugin step with no --model opus',
      reviewFixture(
        VALID_REVIEW_PROMPT,
        `--allowedTools "${REQUIRED_INLINE_COMMENT_TOOL},Bash(gh pr comment:*)" ${FULL_DENY_ARGS}`
      ),
      ['claude-code-review.yml:claude-review: the /code-review step must pass --model opus'],
    ],
    [
      'flags a plugin step on another model',
      reviewFixture(
        VALID_REVIEW_PROMPT,
        `--model sonnet --allowedTools "${REQUIRED_INLINE_COMMENT_TOOL}" ${FULL_DENY_ARGS}`
      ),
      ['claude-code-review.yml:claude-review: the /code-review step must pass --model opus'],
    ],
    [
      // The broad-review step: a free-form prompt, so neither --comment nor --model applies
      // to it, but it still posts inline comments. Alone in the file, it leaves the bug review
      // missing entirely, which must be flagged.
      'flags a review file whose only agent step is not the /code-review plugin',
      reviewFixture(
        'REPO: owner/repo\nPerform a comprehensive code review.',
        `--allowedTools "${REQUIRED_INLINE_COMMENT_TOOL}" ${FULL_DENY_ARGS}`
      ),
      ['claude-code-review.yml:claude-review: no /code-review plugin step'],
    ],
    [
      'accepts a free-form review step beside the plugin step',
      fixture(
        'claude-review',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(FULL_REVIEW_ARGS, VALID_REVIEW_PROMPT)}\n${agentStep(
          `--allowedTools "${REQUIRED_INLINE_COMMENT_TOOL}" ${FULL_DENY_ARGS}`,
          'REPO: owner/repo\nPerform a comprehensive code review.'
        )}`
      ),
      [],
    ],
    [
      'still requires the inline-comment tool on the free-form step',
      fixture(
        'claude-review',
        TEN_MINUTES,
        `${CHECKOUT_STEP}\n${agentStep(FULL_REVIEW_ARGS, VALID_REVIEW_PROMPT)}\n${agentStep(
          `--allowedTools "Bash(gh pr comment:*)" ${FULL_DENY_ARGS}`,
          'REPO: owner/repo\nPerform a comprehensive code review.'
        )}`
      ),
      [
        `claude-code-review.yml:claude-review: --allowedTools is missing ${REQUIRED_INLINE_COMMENT_TOOL}`,
      ],
    ],
    [
      'is clean on a fixture that satisfies both review-specific rules',
      reviewFixture(VALID_REVIEW_PROMPT, FULL_REVIEW_ARGS),
      [],
    ],
  ])('%s', (_title, yaml, expected) => {
    expect(findWorkflowProblems('claude-code-review.yml', parseWorkflow(yaml))).toEqual(expected);
  });

  it('does not apply the review-specific rules to a non-review file', () => {
    // Same broken fixture (no --comment, no inline-comment tool) as above, but scoped under
    // fileName 'f.yml' — REQUIRED_COMMENT_FILES must not fire outside claude-code-review.yml.
    const yaml = fixture(
      'claude',
      TEN_MINUTES,
      `      - uses: actions/checkout@v7
        with:
          persist-credentials: false
${agentStep(FULL_DENY_ARGS, '/code-review:code-review owner/repo/pull/1')}`
    );
    expect(findWorkflowProblems('f.yml', parseWorkflow(yaml))).toEqual([]);
  });
});

describe('findRestoredFilesNoteProblems — negative controls (module doc, point 12)', () => {
  const STEP = `${REVIEW_FILE}:${REVIEW_JOB}: agent step`;
  const noteWith = (...sentences: string[]): string =>
    `Review this.\n\n${RESTORED_NOTE_START}: ${sentences.join(' ')}`;
  const FIRST = noteWith(...RESTORED_NOTE_SENTENCES, PR_COPIES_SENTENCE);
  const LATER = noteWith(...RESTORED_NOTE_SENTENCES, MAIN_COPIES_SENTENCE);

  function problemsFor(...prompts: string[]): string[] {
    const steps = prompts.map((prompt) => agentStep(FULL_REVIEW_ARGS, prompt)).join('\n');
    return findRestoredFilesNoteProblems(
      parseWorkflow(fixture(REVIEW_JOB, TEN_MINUTES, `${CHECKOUT_STEP}\n${steps}`))
    );
  }

  it('accepts a first step on the pull request copies and a later one on main copies', () => {
    expect(problemsFor(FIRST, LATER)).toEqual([]);
  });

  it('flags a step with no note, and a job with no agent step', () => {
    expect(problemsFor('Review this.', LATER)).toEqual([
      `${STEP} 1 has no "${RESTORED_NOTE_START}" paragraph`,
    ]);
    expect(problemsFor(FIRST, 'Review this.')).toEqual([
      `${STEP} 2 has no "${RESTORED_NOTE_START}" paragraph`,
    ]);
    expect(problemsFor()).toEqual([`${REVIEW_FILE}:${REVIEW_JOB}: no agent step`]);
  });

  it.each([...RESTORED_NOTE_SENTENCES])('flags a note without: %s', (dropped) => {
    const kept = RESTORED_NOTE_SENTENCES.filter((sentence) => sentence !== dropped);
    expect(problemsFor(noteWith(...kept, PR_COPIES_SENTENCE), LATER)).toEqual([
      `${STEP} 1: the note does not say "${dropped}"`,
    ]);
  });

  it('flags the two steps in the other order, where each names the wrong copies', () => {
    expect(problemsFor(LATER, FIRST)).toEqual([
      `${STEP} 1: the note does not say "${PR_COPIES_SENTENCE}"`,
      `${STEP} 1: the note wrongly says "${MAIN_COPIES_SENTENCE}"`,
      `${STEP} 2: the note does not say "${MAIN_COPIES_SENTENCE}"`,
      `${STEP} 2: the note wrongly says "${PR_COPIES_SENTENCE}"`,
    ]);
  });
});

describe('codeql.yml (DECISIONS #115)', () => {
  const parsed = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS_DIR, 'codeql.yml'), 'utf8')
  ) as JsonRecord;
  const jobs = isRecord(parsed.jobs) ? parsed.jobs : {};
  const jobNames = Object.keys(jobs);
  const job = (isRecord(jobs.analyze) ? jobs.analyze : {}) as JsonRecord;
  // `on` is a YAML 1.1 boolean in some parsers; the `yaml` package keeps the key as 'on'.
  const triggers = isRecord(parsed.on) ? parsed.on : {};

  it('has exactly one job, named analyze', () => {
    expect(jobNames).toEqual(['analyze']);
  });

  it('runs on pull_request, push to main, and a weekly schedule', () => {
    expect(Object.keys(triggers).sort()).toEqual(['pull_request', 'push', 'schedule']);
    expect(isRecord(triggers.push) ? triggers.push.branches : null).toEqual(['main']);
    expect(Array.isArray(triggers.schedule) ? triggers.schedule : []).toHaveLength(1);
    // No path filter on any trigger (same rule as ci.yml), and no `needs:`.
    expect(JSON.stringify(triggers)).not.toMatch(/paths/);
    expect(job.needs).toBeUndefined();
  });

  it('caps timeout-minutes', () => {
    const minutes = job['timeout-minutes'];
    expect(typeof minutes).toBe('number');
    expect(Number(minutes)).toBeGreaterThan(0);
    expect(Number(minutes)).toBeLessThanOrEqual(60);
  });

  it('holds exactly contents: read and security-events: write', () => {
    expect(job.permissions).toEqual({ contents: 'read', 'security-events': 'write' });
    expect(parsed.permissions).toBeUndefined();
  });

  it('is skipped, not red, while the repository is private', () => {
    expect(job.if).toBe('github.event.repository.private == false');
  });

  it('checks out without persisting credentials and analyzes javascript-typescript, no build', () => {
    const steps = stepsOf(job);
    const checkout = steps.find((step) => usesStartsWith(step, 'actions/checkout@'));
    expect(checkout).toBeDefined();
    expect(stepWith(checkout ?? {})['persist-credentials']).toBe(false);
    const init = steps.find((step) => usesStartsWith(step, 'github/codeql-action/init@'));
    expect(stepWith(init ?? {}).languages).toBe('javascript-typescript');
    expect(stepWith(init ?? {})['build-mode']).toBe('none');
    expect(steps.some((step) => usesStartsWith(step, 'github/codeql-action/analyze@'))).toBe(true);
  });

  it('pins every action to a full commit SHA with a version comment', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, 'codeql.yml'), 'utf8');
    const uses = text.split('\n').filter((line) => /^\s*-?\s*uses:/.test(line));
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const line of uses) {
      expect(line).toMatch(/uses: \S+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/);
    }
  });
});
