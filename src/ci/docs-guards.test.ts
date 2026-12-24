import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { ymdProblem } from '../sync/calendar.js';
import { apiRoutes } from './api-routes.js';

/**
 * Documentation guards (DECISIONS #67).
 *
 * The architecture doc and the decision records are only useful while they are true. Before this
 * suite, `docs/ARCHITECTURE.md` had drifted into describing a flow the project no longer led
 * with, and the decision log was one 170 KB file in which a replaced decision (the import id
 * format) still read as current. Nothing failed when either went stale. This suite makes the
 * mechanical half of "the docs are true" a CI failure. Wherever it can, it compares a document
 * with its SOURCE for equality, in both directions, so a stale line fails as loudly as a missing
 * one:
 *
 *   1. Decision records: one file per decision under `docs/decisions/`, each with its own number
 *      (the old log without a gap, later ones 1000 plus their ticket, DECISIONS #183), a
 *      well-formed header and no unknown header keys, and each named after its title in whole
 *      words (DECISIONS #118).
 *   2. Relations hold from both ends. A decision that is superseded or amended names the later
 *      decision in its Status and says what changed in a `Since then` line; the later decision
 *      names it back in `Supersedes` / `Amends`. So a new decision that replaces an old one
 *      cannot leave the old one reading as current.
 *   3. The index in `docs/DECISIONS.md` is exactly what the file headers render to. The headers
 *      are the single source; a failure prints the rows to paste.
 *   4. The architecture docs name only repository paths that exist.
 *   5. The module map's table for each mapped directory lists exactly that directory's source
 *      files, and every source directory is either mapped or deliberately left out by name. A
 *      new module, a deleted module and a new directory all fail until the map is updated.
 *   6. The architecture doc's `/api/...` paths are exactly the API routes on disk (read by
 *      `./api-routes.ts`, which `openapi-guard.test.ts` shares for `docs/openapi.yaml`), and its
 *      decision link labels are all defined and each points at its own decision.
 *   7. Every relative link in the docs resolves, and every "DECISIONS #N" reference anywhere in
 *      the repository points at a decision that exists.
 *   8. `docs/STATUS.md` stays a current-state page (DECISIONS #116): its three sections are
 *      there, it is short, and it carries no dated entry, no to-do, and no pull request or ticket number. It replaced a
 *      dated log of everything that shipped, which grew to 1,600 lines.
 *   9. The published docs carry no private references: no `claude.ai/` or `linear.app/` link,
 *      no link to a pull request or an Actions run outside a short list of public projects, and
 *      no home directory path (DECISIONS #118).
 *
 * What this suite cannot check is whether the prose is right. That stays a review job.
 *
 * Pure fs, repo root = `process.cwd()` (the same convention as `workflow-guards.test.ts`). Run
 * via `npm run test:sync -- src/ci/docs-guards.test.ts`.
 */

const ROOT = process.cwd();
const DECISIONS_DIR = path.join(ROOT, 'docs', 'decisions');
const INDEX_FILE = 'docs/DECISIONS.md';
const ARCHITECTURE_FILE = 'docs/ARCHITECTURE.md';
const MODULE_MAP_FILE = 'docs/reference/module-map.md';
const STATUS_FILE = 'docs/STATUS.md';

/** The sections `docs/STATUS.md` must keep, as its `##` headings (DECISIONS #116). */
const STATUS_SECTIONS = ['## What works', '## Known issues and limits', '## Planned'];

/** A current-state page well past this has turned back into a log. */
const STATUS_MAX_LINES = 400;

/**
 * The areas a decision can belong to, in the order their sections appear in the index (the
 * index is rendered in this order). A new area is a new entry here; its `###` section then
 * appears in the expected index by itself.
 */
const AREAS = [
  'Product and architecture',
  'Sync and matching',
  'Import and YNAB',
  'Credentials and security',
  'Web app and review',
  'Worker and jobs',
  'Providers and patches',
  'CI and process',
  'Documentation',
];

/** The only keys a decision header may carry. A typo such as `Since Then` fails here. */
const HEADER_KEYS = new Set([
  'Status',
  'Date',
  'Area',
  'Original title',
  'Supersedes',
  'Amends',
  'Recorded',
  'Since then',
]);

/** So the suite can't pass vacuously against an empty or half-migrated directory: the log held
 *  54 entries when it was split (2026-10-05), and decisions are never deleted. */
const MIN_DECISIONS = 54;

/** The last decision that got the next free number. Later ones take theirs from their ticket, so
 *  that two pull requests that are open at the same time cannot take the same (DECISIONS #183). */
const LAST_SEQUENTIAL = 183;
const TICKET_OFFSET = 1000;

/** Files in `docs/decisions/` that are not decision records. The template's worked example
 *  links to a file that does not exist, by design, so it is also left out of the link check. */
const NON_DECISION_FILES = new Set(['TEMPLATE.md']);

/**
 * Words a shortened decision file name may not end on (DECISIONS #118). The log's split cut names
 * at a length limit, and some stopped mid-phrase: `…-android-tls-fingerprint-and.md`,
 * `…-stdin-heredoc-do-not.md`. These are the closed-class words such a cut leaves dangling:
 * articles and determiners, conjunctions, negations, auxiliaries and prepositions. A name that
 * is the whole title may end on any word.
 */
const DANGLING_WORDS = new Set([
  ...['a', 'an', 'the', 'its', 'every', 'each', 'no', 'one'],
  ...['and', 'or', 'but', 'do', 'does', 'not', 'never', 'is', 'are', 'be'],
  ...['to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'as', 'from', 'into', 'than'],
  ...['before', 'after'],
]);

/**
 * Paths the architecture docs may name although they are absent from a fresh checkout: the
 * gitignored live files the running app reads and writes. Everything else they name must exist.
 */
const LIVE_PATHS = new Set([
  'config/accounts.json',
  'config/provider-rules.json',
  'config/category-rules.json',
  'config/payee-aliases.json',
  // The OneZero app's client certificate and key, supplied by the user (DECISIONS #119).
  'config/onezero-client.pem',
  'data/sync-decisions.json',
  // One timing report per sync run, and the baseline built from them (src/sync/sync-timings-io.ts).
  'data/sync-timings/',
  // One stored balance check per YNAB account (src/sync/reconcile-check-io.ts, DECISIONS #155).
  'data/reconcile/checks/',
  // One reconcile record per YNAB account (src/sync/reconcile-check-io.ts, DECISIONS #157).
  'data/reconcile/reconciled/',
  // Created by the first rewrite of the alias file and of the ledger (src/sync/store-file.ts).
  'config/backups/',
  'data/backups/',
  // The server's log file and its directory, created at boot (src/sync/log-file.ts).
  'data/logs/',
  'data/logs/events.jsonl',
]);

/** Directory names never descended into: dependencies, build output, and the sibling checkouts
 *  the main checkout keeps under `.claude/worktrees`. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.next-realsync',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  'worktrees',
]);

/**
 * Directories whose source files the module map must list, one `` ### `dir/` `` section each.
 * Only files directly inside a directory count (the scan is not recursive), which is why a new
 * subdirectory has to be decided on too: see `SUBDIRS_LEFT_OUT`.
 */
const MAPPED_DIRS = [
  'src/sync',
  'src/credentials',
  'src/launcher',
  'src/demo',
  'src/ynab',
  'web/src/lib',
  'web/src/lib/import',
  'web/src/stores',
  'scripts',
  'mcp-servers/israeli-banks/src',
  'mcp-servers/review/src',
];

/**
 * Source directories that are deliberately NOT in the module map, by parent. Every directory
 * directly under one of these parents must be either mapped or named here, so a new directory
 * fails until someone decides which it is.
 */
const DIRS_LEFT_OUT: Record<string, string[]> = {
  // Test-only guards and their support code.
  src: ['ci'],
  // Described as groups in the module map's "Other web directories" table, not file by file.
  'web/src': ['app', 'components', 'hooks', 'scenarios', 'test-support'],
};

/** Subdirectory names allowed inside a mapped directory without a section of their own. */
const SUBDIRS_LEFT_OUT = new Set(['test-support']);

interface Decision {
  file: string;
  number: number;
  title: string;
  status: string;
  date: string;
  area: string;
  supersedes: string;
  amends: string;
  sinceThen: string;
}

const fileCache = new Map<string, string>();

/** A repo-relative file's text. Cached: several tests read the same documents. */
function read(relative: string): string {
  let text = fileCache.get(relative);
  if (text === undefined) {
    text = fs.readFileSync(path.join(ROOT, relative), 'utf8');
    fileCache.set(relative, text);
  }
  return text;
}

/** Every first capture group of `pattern` (which must be global) in `text`. */
function captures(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].flatMap((match) => match[1] ?? []);
}

/** The decision numbers a header value refers to: `[#40](0040-x.md), [#43](…)` → `[40, 43]`. */
function numbersIn(value: string): number[] {
  return captures(value, /#(\d+)/g).map(Number);
}

/** `[#40](0040-x.md)` → `#40`, to read a status as plain words. */
function stripLinks(text: string): string {
  return text.replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1').trim();
}

function decisionFiles(): string[] {
  return fs
    .readdirSync(DECISIONS_DIR)
    .filter((name) => name.endsWith('.md') && !NON_DECISION_FILES.has(name))
    .sort();
}

/**
 * Parses one decision file's header: the `# N. Title` line, a blank line, then a contiguous
 * block of `- **Key:** value` lines. Throws a readable error naming the file, so a malformed
 * header fails the test that asked for it and not the whole suite at load time.
 */
function parseDecision(file: string): Decision {
  const lines = read(`docs/decisions/${file}`).split('\n');
  const heading = /^# (\d+)\. (.+)$/.exec(lines[0] ?? '');
  if (!heading?.[1] || !heading[2] || lines[1] !== '') {
    throw new Error(`${file}: must start with "# N. Title" and a blank line`);
  }
  const fields = new Map<string, string>();
  for (const line of lines.slice(2)) {
    if (line === '') break;
    const field = /^- \*\*([^*]+):\*\* (.+)$/.exec(line);
    const key = field?.[1];
    if (!key || !field[2] || !HEADER_KEYS.has(key) || fields.has(key)) {
      throw new Error(
        `${file}: bad header line "${line.slice(0, 60)}". Each line is "- **Key:** value", ` +
          `once per key, with a key from: ${[...HEADER_KEYS].join(', ')}`
      );
    }
    fields.set(key, field[2].trim());
  }
  const required = (key: string): string => {
    const value = fields.get(key);
    if (value === undefined) throw new Error(`${file}: header has no "- **${key}:**" line`);
    return value;
  };
  return {
    file,
    number: Number(heading[1]),
    title: heading[2].trim(),
    status: required('Status'),
    date: required('Date'),
    area: required('Area'),
    supersedes: fields.get('Supersedes') ?? '',
    amends: fields.get('Amends') ?? '',
    sinceThen: fields.get('Since then') ?? '',
  };
}

let decisionCache: Decision[] | undefined;

/** Every decision, in file-name order. Lazy, so a parse error surfaces inside a test. */
function allDecisions(): Decision[] {
  decisionCache ??= decisionFiles().map(parseDecision);
  return decisionCache;
}

/** What is wrong with the numbers of the log, one line for each problem. */
function numberingProblems(decisions: readonly Pick<Decision, 'file' | 'number'>[]): string[] {
  const problems: string[] = [];
  const fileOf = new Map<number, string>();
  for (const { file, number } of decisions) {
    const prefix = String(number).padStart(4, '0');
    const taken = fileOf.get(number);
    if (!new RegExp(`^${prefix}-[a-z0-9-]+\\.md$`).test(file)) {
      problems.push(`${file}: says it is decision ${number}`);
    } else if (taken !== undefined) {
      problems.push(`${file}: ${number} is the number of ${taken} already`);
    } else if (number > LAST_SEQUENTIAL && number <= TICKET_OFFSET) {
      problems.push(`${file}: a new decision has the number 1000 plus the number of its ticket`);
    }
    fileOf.set(number, taken ?? file);
  }
  for (let number = 1; number <= LAST_SEQUENTIAL; number++) {
    if (!fileOf.has(number)) problems.push(`no decision has the number ${number}`);
  }
  return problems;
}

/** One title word as a file name spells it: lower case, every other character a hyphen. An
 *  apostrophe is dropped or becomes a hyphen; the tree has both (`banks`, `tsx-s`). */
function wordSlug(word: string, apostrophe: '' | '-'): string {
  return word
    .toLowerCase()
    .replace(/['’]/g, apostrophe)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The title in full as a file name spells it, apostrophes as hyphens: what a new file is called. */
function titleSlug(title: string): string {
  return title
    .split(/\s+/)
    .map((word) => wordSlug(word, '-'))
    .filter(Boolean)
    .join('-');
}

/**
 * Every file-name slug a title allows: its first k whole words for each k, in either apostrophe
 * spelling, each with the last word it keeps and whether it is the whole title. A hyphenated
 * title word (`sign-in`, `two-hour`) is one word, so a cut inside it is not allowed.
 */
function titleSlugs(title: string): Map<string, { lastWord: string; whole: boolean }> {
  const slugs = new Map<string, { lastWord: string; whole: boolean }>();
  for (const apostrophe of ['', '-'] as const) {
    const words = title
      .split(/\s+/)
      .map((word) => ({ word, slug: wordSlug(word, apostrophe) }))
      .filter(({ slug }) => slug !== '');
    words.forEach(({ word }, index) => {
      slugs.set(
        words
          .slice(0, index + 1)
          .map(({ slug }) => slug)
          .join('-'),
        { lastWord: wordSlug(word, ''), whole: index === words.length - 1 }
      );
    });
  }
  return slugs;
}

/** What is wrong with a decision's file name, or null: it must be its title's first whole words,
 *  and a shortened one must not end on a dangling word. */
function fileNameProblem({ file, title }: Pick<Decision, 'file' | 'title'>): string | null {
  const slug = file.replace(/^\d{4}-/, '').replace(/\.md$/, '');
  const expected = `${file.slice(0, 5)}${titleSlug(title)}.md`;
  const allowed = titleSlugs(title).get(slug);
  if (allowed === undefined) {
    return `${file}: not the first whole words of its title; name it ${expected}`;
  }
  if (!allowed.whole && DANGLING_WORDS.has(allowed.lastWord)) {
    return `${file}: cut off after "${allowed.lastWord}"; name it ${expected}`;
  }
  return null;
}

/** `Active`, `Superseded by #40`, or `Amended by #17, #24`, read from a linked status. */
function statusKind(decision: Decision): 'active' | 'superseded' | 'amended' | 'invalid' {
  const status = stripLinks(decision.status);
  if (status === 'Active') return 'active';
  if (/^Superseded by #\d+$/.test(status)) return 'superseded';
  if (/^Amended by #\d+(, #\d+)*$/.test(status)) return 'amended';
  return 'invalid';
}

/**
 * The index exactly as `docs/DECISIONS.md` must carry it under `## Index`: one section per area
 * in `AREAS` order, rows in number order. Links in a file's status are relative to
 * `docs/decisions/`; the index sits one directory up.
 */
function renderIndex(decisions: Decision[]): string {
  const sections = AREAS.flatMap((area) => {
    const rows = decisions
      .filter((decision) => decision.area === area)
      .sort((a, b) => a.number - b.number)
      .map(
        (d) =>
          `| [${d.number}](decisions/${d.file}) | ${d.title} | ${d.date} | ` +
          `${d.status.replaceAll('](', '](decisions/')} |`
      );
    if (rows.length === 0) return [];
    return [[`### ${area}`, '', '| # | Decision | Date | Status |', '|---|---|---|---|', ...rows]];
  });
  return `${sections.map((section) => section.join('\n')).join('\n\n')}\n`;
}

/** Repository directories at the top level, which is what makes a backticked token "a path". */
function topLevelDirs(): string[] {
  return fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map((entry) => entry.name);
}

/** Backticked tokens that are repository paths. Globs, placeholders and prose are left out. */
function namedPaths(text: string): string[] {
  const roots = topLevelDirs().map((dir) => `${dir}/`);
  const tokens = captures(text, /`([^`\n]+)`/g).filter(
    (token) => !/[\s*<>{}…]/.test(token) && roots.some((root) => token.startsWith(root))
  );
  return [...new Set(tokens)].sort();
}

/** Names of the directories directly inside a repo-relative directory. */
function subdirsOf(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** Names of the non-test source files directly inside a repo-relative directory. */
function sourceFilesIn(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir))
    .filter((name) => /\.tsx?$/.test(name) && !/\.(test|d)\.tsx?$/.test(name))
    .sort();
}

/** The names in the first column of the module map's table for `dir`, or null if no section. */
function mappedNames(dir: string): string[] | null {
  const section = read(MODULE_MAP_FILE)
    .split(/^(?=### )/m)
    .find((part) => part.startsWith(`### \`${dir}/\`\n`));
  return section === undefined ? null : captures(section, /^\| `([^`\n]+)` \|/gm).sort();
}

/** Repo-relative paths of the files under `dir` whose names match, skipping `SKIP_DIRS`. */
function filesUnder(dir: string, matching: RegExp): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : filesUnder(relative, matching);
    return entry.isFile() && matching.test(entry.name) ? [relative] : [];
  });
}

/**
 * Every markdown document the project keeps: the rule file (`AGENTS.md`), `CLAUDE.md`, which
 * imports it, the README, and everything under `docs/`.
 */
function markdownDocs(): string[] {
  return [
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    ...filesUnder('docs', /\.md$/).filter((file) => !NON_DECISION_FILES.has(path.basename(file))),
  ];
}

/**
 * The Markdown a reader of the public repository sees: the root documents and everything under
 * `docs/`, the decision template included.
 */
function publishedDocs(): string[] {
  return [
    ...['AGENTS.md', 'CLAUDE.md', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SUPPORT.md'],
    ...filesUnder('docs', /\.md$/),
  ];
}

/**
 * Public projects whose pull requests or Actions runs a doc may link to in full. The docs cite
 * the upstream scraper's pull requests (#1172, #1209) by number; a full link to one is fine. A
 * link to this repository's own pull requests or runs is not: they are private history. Only the
 * decision records cite them, by number (`private-references.test.ts`, DECISIONS #142).
 */
const PUBLIC_PROJECTS = new Set(['eshaham/israeli-bank-scrapers']);

/**
 * What must never appear in a published doc (DECISIONS #118), each with why. A finding is
 * `file:line: excerpt`, so the fix is one search away.
 */
const PRIVATE_REFERENCES: {
  name: string;
  pattern: RegExp;
  allowed?: (match: RegExpMatchArray) => boolean;
}[] = [
  // Session, artifact and project links: private to the account that made them.
  { name: 'a claude.ai link', pattern: /claude\.ai\//gi },
  // Linear issue and project URLs carry the workspace, so they are private to it.
  { name: 'a linear.app link', pattern: /linear\.app\//gi },
  {
    name: 'a link to a pull request or an Actions run',
    pattern: /github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|actions\/runs)\//gi,
    allowed: (match) => PUBLIC_PROJECTS.has((match[1] ?? '').toLowerCase()),
  },
  // A home directory names a person and a machine. Generic `~/.claude/...` paths stay.
  { name: 'a home directory path', pattern: /\/(?:Users|home)\/[\w.-]+/g },
];

/** Every private reference in `text`, as `file:line: excerpt`. */
function privateReferences(file: string, text: string): string[] {
  return PRIVATE_REFERENCES.flatMap(({ name, pattern, allowed }) =>
    [...text.matchAll(pattern)]
      .filter((match) => !allowed?.(match))
      .map((match) => {
        const line = text.slice(0, match.index ?? 0).split('\n').length;
        return `${file}:${line}: ${name} (${match[0]})`;
      })
  );
}

/**
 * Relative link targets in a markdown text, anchors dropped: inline `[text](target)` links and
 * reference definitions (`[label]: target` on a line of its own). External links and links
 * within the same page are left out.
 */
function relativeLinks(text: string): string[] {
  return [...captures(text, /\]\(([^)\s]+)\)/g), ...captures(text, /^\[[^\]\n]+\]:\s*(\S+)\s*$/gm)]
    .filter((target) => !/^(https?:|mailto:|#)/.test(target))
    .map((target) => target.replace(/#.*$/, ''));
}

describe('decision records (docs/decisions)', () => {
  it('has one file per decision, each with its own number and named after it', () => {
    const decisions = allDecisions();
    expect(decisions.length).toBeGreaterThanOrEqual(MIN_DECISIONS);
    expect(numberingProblems(decisions)).toEqual([]);
  });

  it('refuses a shared number, a gap in the old log and a new number that is no ticket', () => {
    // The rule itself, on made-up logs, so a loosened rule fails here while the real log passes.
    const log = (...extra: { file: string; number: number }[]) => [
      ...Array.from({ length: LAST_SEQUENTIAL }, (_, index) => ({
        file: `${String(index + 1).padStart(4, '0')}-x.md`,
        number: index + 1,
      })),
      ...extra,
    ];
    const next = LAST_SEQUENTIAL + 1;
    expect(numberingProblems(log())).toEqual([]);
    // Two tickets that were worked on at the same time, merged in any order.
    expect(
      numberingProblems(
        log({ file: '1089-x.md', number: 1089 }, { file: '1090-x.md', number: 1090 })
      )
    ).toEqual([]);
    expect(
      numberingProblems(
        log({ file: '1089-x.md', number: 1089 }, { file: '1089-y.md', number: 1089 })
      )
    ).toEqual([expect.stringMatching(/1089-y\.md: 1089 is the number of 1089-x\.md/)]);
    expect(numberingProblems(log({ file: `0${next}-x.md`, number: next }))).toEqual([
      expect.stringMatching(/1000 plus the number of its ticket/),
    ]);
    expect(numberingProblems(log().filter(({ number }) => number !== 40))).toEqual([
      'no decision has the number 40',
    ]);
    expect(numberingProblems(log({ file: '1089-x.md', number: 1090 }))).toEqual([
      expect.stringMatching(/says it is decision 1090/),
    ]);
  });

  it('names each file after its title, in whole words, never cut off after a function word', () => {
    // A rename moves every link to the file: the index, other records' headers, the docs and code
    // comments. The "resolves every relative link" test below finds one that was missed.
    expect(allDecisions().flatMap((decision) => fileNameProblem(decision) ?? [])).toEqual([]);
  });

  it('accepts a whole title or a clean shortening, and refuses a cut mid-phrase or mid-word', () => {
    // The rule itself, on titles of the shapes the log holds, so a loosened rule fails here even
    // while every real file name passes.
    const named = (file: string, title: string): string | null => fileNameProblem({ file, title });
    const title = "Present OneZero's rotated certificate, Android TLS fingerprint and User-Agent";
    expect(
      named(
        '0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md',
        title
      )
    ).toBeNull();
    expect(named('0087-present-onezeros-rotated-certificate.md', title)).toBeNull();
    expect(
      named('0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and.md', title)
    ).toMatch(/cut off after "and"/);
    expect(named('0001-retry-a-rejected-cal-sign.md', 'Retry a rejected Cal sign-in once')).toMatch(
      /not the first whole words/
    );
    expect(named('0001-scan-the-code.md', 'Publish a policy and scan the code')).toMatch(
      /not the first whole words/
    );
    // A whole title may end on a function word: "an open one" is the end of the phrase.
    expect(named('0001-never-reuse-an-open-one.md', 'Never reuse an open one')).toBeNull();
  });

  it('gives every decision a valid status, a real date, a known area and an index-safe title', () => {
    const problems = allDecisions().flatMap((decision) => [
      ...(statusKind(decision) === 'invalid'
        ? [
            `${decision.file}: status must be "Active", "Superseded by #N" or "Amended by #N, #M", ` +
              `found "${stripLinks(decision.status)}"`,
          ]
        : []),
      ...(ymdProblem(decision.date) === null
        ? []
        : [`${decision.file}: "${decision.date}" is not a real date`]),
      ...(AREAS.includes(decision.area)
        ? []
        : [`${decision.file}: unknown area "${decision.area}"`]),
      ...(decision.title.includes('|') ? [`${decision.file}: a title cannot contain "|"`] : []),
    ]);
    expect(problems).toEqual([]);
  });

  it('links every decision a header refers to, to that decision and never to itself', () => {
    const decisions = allDecisions();
    const fileOf = new Map(decisions.map((decision) => [decision.number, decision.file]));

    const references = decisions.flatMap((decision) =>
      [decision.status, decision.supersedes, decision.amends, decision.sinceThen].flatMap((value) =>
        numbersIn(value).map((target) => ({ decision, value, target }))
      )
    );
    // The log was split with replaced decisions already in it (the import id format, the time-zone
    // handling). No references at all would mean the header lines were lost.
    expect(references.length).toBeGreaterThan(MIN_DECISIONS);

    const broken = references
      .filter(
        ({ decision, value, target }) =>
          target === decision.number ||
          !fileOf.has(target) ||
          !value.includes(`[#${target}](${fileOf.get(target)})`)
      )
      .map(
        ({ decision, target }) =>
          `${decision.file}: #${target} must link to decision ${target}'s file`
      );
    expect(broken).toEqual([]);
  });

  it('keeps supersedes and amends true from both ends', () => {
    const decisions = allDecisions();
    const byNumber = new Map(decisions.map((decision) => [decision.number, decision]));
    const problems: string[] = [];

    for (const earlier of decisions) {
      const kind = statusKind(earlier);
      if (kind !== 'superseded' && kind !== 'amended') continue;
      const field = kind === 'superseded' ? 'supersedes' : 'amends';
      for (const laterNumber of numbersIn(earlier.status)) {
        const later = byNumber.get(laterNumber);
        if (later && !numbersIn(later[field]).includes(earlier.number)) {
          problems.push(
            `${later.file}: its header must list #${earlier.number} under ${field}, as ${earlier.file} says`
          );
        }
      }
    }
    for (const later of decisions) {
      for (const earlierNumber of numbersIn(later.supersedes)) {
        const earlier = byNumber.get(earlierNumber);
        if (
          earlier &&
          !(
            statusKind(earlier) === 'superseded' && numbersIn(earlier.status).includes(later.number)
          )
        ) {
          problems.push(
            `${earlier.file}: status must be "Superseded by #${later.number}", as ${later.file} says`
          );
        }
      }
      for (const earlierNumber of numbersIn(later.amends)) {
        const earlier = byNumber.get(earlierNumber);
        // A decision amended by one and later superseded by another keeps only the stronger status.
        const acknowledged =
          earlier !== undefined &&
          (statusKind(earlier) === 'superseded' ||
            (statusKind(earlier) === 'amended' &&
              numbersIn(earlier.status).includes(later.number)));
        if (earlier && !acknowledged) {
          problems.push(
            `${earlier.file}: status must say "Amended by #${later.number}", as ${later.file} says`
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('says what changed on every decision that is no longer simply active', () => {
    const silent = allDecisions()
      .filter((decision) => statusKind(decision) !== 'active')
      .filter((decision) => {
        const explained = numbersIn(decision.sinceThen);
        return !numbersIn(decision.status).every((number) => explained.includes(number));
      })
      .map(
        (decision) => `${decision.file}: "Since then" must mention every decision its status names`
      );
    expect(silent).toEqual([]);
  });
});

describe('decision index (docs/DECISIONS.md)', () => {
  it('is exactly what the decision headers render to', () => {
    const marker = '\n## Index\n\n';
    const index = read(INDEX_FILE);
    expect(index).toContain(marker);
    // The headers are the source. On a mismatch the diff below IS the fix: paste the expected rows.
    expect(index.slice(index.indexOf(marker) + marker.length)).toBe(renderIndex(allDecisions()));
  });
});

describe('architecture docs', () => {
  it.each([ARCHITECTURE_FILE, MODULE_MAP_FILE])(
    '%s names only repository paths that exist',
    (file) => {
      const paths = namedPaths(read(file));
      // Vacuity guard: a doc that names almost no paths is not the map this suite protects.
      expect(paths.length).toBeGreaterThan(20);
      expect(
        paths.filter((named) => !LIVE_PATHS.has(named) && !fs.existsSync(path.join(ROOT, named)))
      ).toEqual([]);
    }
  );

  it.each(MAPPED_DIRS)('the module map lists exactly the source files of %s', (dir) => {
    // Equality, so a new module fails and so does a row for a module that was renamed or deleted.
    expect(mappedNames(dir)).toEqual(sourceFilesIn(dir));
  });

  it('maps every source directory, or leaves it out by name', () => {
    const undecided = [
      ...Object.entries(DIRS_LEFT_OUT).flatMap(([parent, leftOut]) =>
        subdirsOf(parent)
          .map((name) => `${parent}/${name}`)
          .filter((dir) => !MAPPED_DIRS.includes(dir) && !leftOut.includes(path.basename(dir)))
      ),
      ...subdirsOf('mcp-servers')
        .map((name) => `mcp-servers/${name}/src`)
        .filter((dir) => !MAPPED_DIRS.includes(dir)),
      // A subdirectory of a mapped directory is decided by a section of its own (web/src/lib/import).
      ...MAPPED_DIRS.flatMap((dir) =>
        subdirsOf(dir)
          .filter((name) => !SUBDIRS_LEFT_OUT.has(name))
          .map((name) => `${dir}/${name}`)
          .filter((sub) => !MAPPED_DIRS.includes(sub))
      ),
    ];
    // Each of these needs a `### \`dir/\`` section in the module map and an entry in MAPPED_DIRS,
    // or a place in DIRS_LEFT_OUT / SUBDIRS_LEFT_OUT with the reason.
    expect(undecided).toEqual([]);
  });

  it('names exactly the API routes that exist', () => {
    const documented = [
      ...new Set(captures(read(ARCHITECTURE_FILE), /`(\/api\/[^`\s]*)`/g)),
    ].sort();
    expect(documented).toEqual(apiRoutes(ROOT));
  });

  it('defines every decision link label it uses, each pointing at its own decision', () => {
    const doc = read(ARCHITECTURE_FILE);
    const used = [...new Set(captures(doc, /\[\d+\]\[(d\d+)\]/g))].sort();
    const defined = captures(doc, /^\[(d\d+)\]: /gm).sort();
    expect(used.length).toBeGreaterThan(20);
    expect(defined).toEqual(used);

    const mislabelled = captures(doc, /^(\[d\d+\]: \S+)$/gm).filter((definition) => {
      const [, label, target] = /^\[d(\d+)\]: (\S+)$/.exec(definition) ?? [];
      return !target?.startsWith(`decisions/${(label ?? '').padStart(4, '0')}-`);
    });
    expect(mislabelled).toEqual([]);
    // And the visible number is the label's number: `[17][d17]`, never `[17][d71]`.
    expect(
      captures(doc, /(\[\d+\]\[d\d+\])/g).filter((use) => !/^\[(\d+)\]\[d\1\]$/.test(use))
    ).toEqual([]);
  });
});

describe('doc links', () => {
  it('resolves every relative link in every markdown document', () => {
    const links = markdownDocs().flatMap((file) =>
      relativeLinks(read(file)).map((target) => ({ file, target }))
    );
    // The index alone links every decision once.
    expect(links.length).toBeGreaterThan(MIN_DECISIONS);

    const broken = links
      .filter(({ file, target }) => !fs.existsSync(path.resolve(ROOT, path.dirname(file), target)))
      .map(({ file, target }) => `${file} -> ${target}`);
    expect(broken).toEqual([]);
  });

  it('points every "DECISIONS #N" reference in the repository at a decision that exists', () => {
    const known = new Set(allDecisions().map(({ number }) => number));
    const references = filesUnder('.', /\.(md|ts|tsx|mjs|js|json|yml|yaml)$/).flatMap((file) =>
      captures(read(file), /DECISIONS(?:\.md)?\s+#(\d+)/g).map((number) => ({
        file,
        number: Number(number),
      }))
    );
    // Code comments, workflow files, AGENTS.md and the reference docs all cite decisions this way.
    expect(references.length).toBeGreaterThan(50);

    const dangling = references
      .filter(({ number }) => !known.has(number))
      .map(({ file, number }) => `${file}: DECISIONS #${number}`);
    expect(dangling).toEqual([]);
  });
});

describe('published docs', () => {
  it('carry no claude.ai or linear.app link, private PR or run link, or home path', () => {
    const files = publishedDocs();
    // Vacuity guard: the decision records alone are over a hundred files.
    expect(files.length).toBeGreaterThan(MIN_DECISIONS);
    expect(files.flatMap((file) => privateReferences(file, read(file)))).toEqual([]);
  });

  it("flags each kind of private reference, and lets a public project's links through", () => {
    // The patterns themselves, so a loosened one fails here even while the docs are clean.
    const found = (text: string): string[] => privateReferences('x.md', text);
    // Built from two pieces so this file itself never carries a private-looking URL.
    expect(found('see https://claude.ai/' + 'code/session_x')).toHaveLength(1);
    expect(found('see https://linear.app/team/issue/')).toHaveLength(1);
    expect(found('see https://github.com/someone/another-repo/pull/12')).toHaveLength(1);
    expect(found('see https://github.com/someone/another-repo/actions/runs/123')).toHaveLength(1);
    expect(found('in /Users/someone/Dev and /home/someone/x')).toHaveLength(2);
    expect(found('line one\nhttps://claude.ai/x')).toEqual([
      'x.md:2: a claude.ai link (claude.ai/)',
    ]);
    expect(found('https://github.com/eshaham/israeli-bank-scrapers/pull/1172')).toEqual([]);
    // A number citation is not a link (`private-references.test.ts` holds those to the records).
    expect(found('PR' + ' #123, `~/.claude/settings.json`, github.com/someone/repo')).toEqual([]);
  });
});

describe('status page (docs/STATUS.md)', () => {
  /** The page's lines, without the empty string a final newline leaves. */
  function statusLines(): string[] {
    return read(STATUS_FILE).trimEnd().split('\n');
  }

  it('keeps its three sections: what works, known issues and limits, planned', () => {
    const headings = statusLines().filter((line) => line.startsWith('## '));
    expect(STATUS_SECTIONS.filter((section) => !headings.includes(section))).toEqual([]);
  });

  it(`stays under ${STATUS_MAX_LINES} lines`, () => {
    expect(statusLines().length).toBeLessThan(STATUS_MAX_LINES);
  });

  it('has no dated entry heading', () => {
    // The old log headed each entry `### What shipped — 2026-11-15`. A change is recorded in
    // CHANGELOG.md; this page says only what is true now.
    expect(statusLines().filter((line) => /^#{1,6} .*\b20\d\d-\d\d-\d\d\b/.test(line))).toEqual([]);
  });

  it('has no to-do checkbox', () => {
    // The old log carried lines such as `- [ ] **Owner, after merge:** pull and rebuild`. Any
    // checkbox is a to-do, whoever it names.
    expect(statusLines().filter((line) => /^\s*[-*+] \[[ xX]\]/.test(line))).toEqual([]);
  });

  it('names no pull request and no ticket', () => {
    // Those point at the private development history; a reader of this page cannot follow them.
    expect(statusLines().filter((line) => /\bYNA-\d+\b|\bPR ?#\d+/.test(line))).toEqual([]);
  });
});
