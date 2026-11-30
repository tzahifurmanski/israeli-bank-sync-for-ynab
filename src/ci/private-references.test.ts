import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * No private reference outside the decision records (DECISIONS #142). The project's pre-release
 * history, its pull requests and its issue tracker are private, so a citation of them dangles for
 * anyone reading the published tree. A comment, a test title or a document says what a thing is
 * for, or cites the decision (`DECISIONS #n`), which is in the tree.
 *
 * Every tracked text file is read, code and documentation alike, except the allow-list below.
 * Five kinds of reference are refused:
 *
 *   1. a ticket id, the tracker's `<TEAM>-<number>` form;
 *   2. a pull request, `PR #n` or `PRs #n and #m`, unless every number is one of the upstream
 *      scraper's public pull requests in `UPSTREAM_PULL_REQUESTS`;
 *   3. an internal change label: `PR` and a hyphen and a capital letter, or a space and a number;
 *   4. the spelled-out form, "pull request" and a number, in any case (the old private
 *      repository's pull requests were also cited that way);
 *   5. in documentation (Markdown and YAML), a short commit hash: in backticks, or after
 *      "commit", "merged", "head" or "squashed", unless it is an upstream commit in
 *      `UPSTREAM_COMMITS`. Code is left out, because its tests use hex strings as fixtures.
 *
 * The exceptions are explicit lists, not "the line mentions upstream": a line that names the
 * patch file (`patches/israeli-bank-scrapers+…`) would otherwise excuse any number on it. Each
 * list entry must stand beside an upstream mention somewhere in the tree (tested below).
 *
 * A bare `#n` is not refused: it is how a list of decisions continues (`DECISIONS #76, #122`).
 * The guard is not exhaustive either: old audit labels have no pattern here. The patterns are
 * built from pieces so that this file never matches itself.
 */
const ROOT = process.cwd();

/** Paths that keep their references, each with its reason. A directory entry ends in `/`. */
const ALLOWED_PATHS: ReadonlyMap<string, string> = new Map([
  [
    'docs/decisions/',
    'decision records are dated history: each cites the change that made it, and its body is never rewritten',
  ],
  [
    'docs/DECISIONS.md',
    "the decision index: its rows render the records' headers, and its preamble says where the citations point",
  ],
]);

/** The upstream scraper's pull requests the tree cites (eshaham/israeli-bank-scrapers), public. */
const UPSTREAM_PULL_REQUESTS: ReadonlySet<number> = new Set([
  560, 1172, 1177, 1182, 1184, 1186, 1199, 1209,
]);
/** Upstream commits the docs cite, likewise public: the head of upstream pull request 1209. */
const UPSTREAM_COMMITS: ReadonlySet<string> = new Set(['5af6496']);

const TICKET_ID = new RegExp('\\bYNA' + '-\\d+', 'i');
/** A pull request citation with any numbers listed after it ("PRs" + " #1 and #2"). */
const PULL_REQUESTS = new RegExp(
  '\\bPRs? ?' + '#\\d+(?:(?:,\\s*|,?\\s+and\\s+|\\s+or\\s+)#\\d+)*',
  'g'
);
const PULL_REQUEST_WORDS = new RegExp('\\bpull' + ' request\\s+#?(\\d+)', 'gi');
const CHANGE_LABEL = new RegExp('\\bPR' + '(?:-[A-Z]\\b| \\d+\\b)');
const SHORT_HASH = /`([0-9a-f]{7,12})`|\b(?:commit|merged?|head|squashed)\s+([0-9a-f]{7,12})\b/gi;
const UPSTREAM = /upstream|israeli-bank-scrapers/i;
const DOCUMENT = /\.(?:md|ya?ml)$/i;
const SKIPPED = /(?:^|\/)package-lock\.json$|\.(?:png|jpe?g|gif|ico|svg|woff2?|ttf|pdf|webp)$/i;

/** The pull request numbers a line cites that are not upstream's listed public ones. */
function privatePullRequests(line: string): number[] {
  return [...line.matchAll(PULL_REQUESTS)]
    .flatMap((match) => [...match[0].matchAll(/#(\d+)/g)].map((number) => Number(number[1])))
    .filter((number) => !UPSTREAM_PULL_REQUESTS.has(number));
}

/** The numbers after a spelled-out "pull request" that are not upstream's listed public ones. */
function spelledOutPullRequests(line: string): number[] {
  return [...line.matchAll(PULL_REQUEST_WORDS)]
    .map((match) => Number(match[1]))
    .filter((number) => !UPSTREAM_PULL_REQUESTS.has(number));
}

/** The short commit hashes a line cites (letters and digits, not a plain number or word) that
 *  are not listed upstream commits. */
function privateHashes(line: string): string[] {
  return [...line.matchAll(SHORT_HASH)]
    .map((match) => (match[1] ?? match[2] ?? '').toLowerCase())
    .filter((hex) => /[a-f]/.test(hex) && /\d/.test(hex) && !UPSTREAM_COMMITS.has(hex));
}

function isAllowed(file: string): boolean {
  return [...ALLOWED_PATHS.keys()].some((entry) =>
    entry.endsWith('/') ? file.startsWith(entry) : file === entry
  );
}

function isScanned(file: string): boolean {
  return !SKIPPED.test(file) && !isAllowed(file);
}

function trackedFiles(): string[] {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return listed.split('\0').filter((file) => file !== '' && fs.existsSync(path.join(ROOT, file)));
}

/** The kinds of private reference one line of `file` carries. */
function referencesIn(file: string, line: string): string[] {
  const kinds: string[] = [];
  if (TICKET_ID.test(line)) kinds.push('a ticket id');
  if (privatePullRequests(line).length > 0) kinds.push('a pull request of this repository');
  if (spelledOutPullRequests(line).length > 0) kinds.push('a spelled-out pull request');
  if (CHANGE_LABEL.test(line)) kinds.push('an internal change label');
  if (DOCUMENT.test(file) && privateHashes(line).length > 0) kinds.push('a short commit hash');
  return kinds;
}

/** `file:line: kind` for every private reference in `text`. */
function offendingLines(file: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, index) =>
      referencesIn(file, line).map((kind) => `${file}:${index + 1}: ${kind}`)
    );
}

describe('private references outside the decision records', () => {
  it('appear in no tracked code, test, script, workflow, config or document', () => {
    const files = trackedFiles().filter(isScanned);
    // Vacuity guard: the code areas and the documentation are both read.
    for (const file of [
      'src/ci/product-name.test.ts',
      'eslint.config.mjs',
      '.github/dependabot.yml',
      'README.md',
      'AGENTS.md',
      'CLAUDE.md',
      'docs/reference/sync-logic.md',
      'docs/STATUS.md',
    ]) {
      expect(files).toContain(file);
    }
    const offenders = files.flatMap((file) =>
      offendingLines(file, fs.readFileSync(path.join(ROOT, file), 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('catches a ticket id in a comment, a test title and a string, in any case', () => {
    const id = 'YNA' + '-123';
    expect(offendingLines('a.ts', `// see ${id}`)).toEqual(['a.ts:1: a ticket id']);
    expect(offendingLines('a.ts', `ok\nit('works (${id.toLowerCase()})', () => {})`)).toEqual([
      'a.ts:2: a ticket id',
    ]);
    expect(offendingLines('a.json', `{ "ticket": "${id}" }`)).toEqual(['a.json:1: a ticket id']);
    expect(offendingLines('docs/x.md', `Fixed in ${id}.`)).toEqual(['docs/x.md:1: a ticket id']);
  });

  it("catches this repository's pull requests and its internal change labels", () => {
    const pr = 'PR' + ' #12';
    expect(offendingLines('docs/x.md', `Merged in ${pr}.`)).toEqual([
      'docs/x.md:1: a pull request of this repository',
    ]);
    expect(offendingLines('a.ts', `// see ${'PRs'} #3 and #4`)).toEqual([
      'a.ts:1: a pull request of this repository',
    ]);
    expect(offendingLines('docs/x.md', `since ${'PR'}-G`)).toEqual([
      'docs/x.md:1: an internal change label',
    ]);
    expect(offendingLines('a.ts', `// retired in ${'PR'} 4`)).toEqual([
      'a.ts:1: an internal change label',
    ]);
  });

  it('catches a spelled-out pull request number in any case', () => {
    const words = 'pull' + ' request';
    expect(offendingLines('docs/x.md', `Measured after ${words} 187 merged.`)).toEqual([
      'docs/x.md:1: a spelled-out pull request',
    ]);
    expect(offendingLines('docs/x.md', `${words.toUpperCase()} #12`)).toEqual([
      'docs/x.md:1: a spelled-out pull request',
    ]);
    expect(offendingLines('docs/x.md', `Upstream ${words} #1209 describes it.`)).toEqual([]);
    expect(offendingLines('docs/x.md', `Open a ${words} for every change.`)).toEqual([]);
  });

  it('catches a short commit hash in a document, and not in code', () => {
    expect(offendingLines('docs/x.md', 'merged as `28155b0`')).toEqual([
      'docs/x.md:1: a short commit hash',
    ]);
    expect(offendingLines('.github/x.yml', '# fixed by commit 28155b0')).toEqual([
      '.github/x.yml:1: a short commit hash',
    ]);
    expect(offendingLines('a.ts', "const head = '28155b0';")).toEqual([]);
    // Milliunit amounts and plain words in backticks are not hashes.
    expect(offendingLines('docs/x.md', '`-40000101` and `deadline`')).toEqual([]);
  });

  it('lets an upstream pull request, a decision reference and ordinary words through', () => {
    expect(offendingLines('a.ts', '// DECISIONS #125, upstream PR #1209')).toEqual([]);
    expect(offendingLines('docs/x.md', 'israeli-bank-scrapers PR #1172 (head `5af6496`)')).toEqual(
      []
    );
    expect(
      offendingLines('docs/x.md', 'DECISIONS #76, #122; open a PR; the PR-review example')
    ).toEqual([]);
    expect(offendingLines('a.ts', "// the 'YNAB' client")).toEqual([]);
    expect(offendingLines('a.ts', '// upstream PRs #1199 and #1186 did not pass here')).toEqual([]);
  });

  it('refuses a private pull request and hash on a line that names the scraper or upstream', () => {
    const patch = 'patches/israeli-bank-scrapers+6.13.0.patch';
    expect(
      offendingLines('docs/x.md', `${patch} changed in ${'PR'} #12, merged \`28155b0\``)
    ).toEqual([
      'docs/x.md:1: a pull request of this repository',
      'docs/x.md:1: a short commit hash',
    ]);
    // Every number of a list is checked: one private number among upstream ones is refused.
    expect(offendingLines('a.ts', `// upstream ${'PRs'} #1209 and #12`)).toEqual([
      'a.ts:1: a pull request of this repository',
    ]);
  });

  it('lists only upstream pull requests and commits that the tree cites beside upstream', () => {
    const upstreamLines = trackedFiles()
      .filter(isScanned)
      .flatMap((file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n'))
      .filter((line) => UPSTREAM.test(line));
    for (const number of UPSTREAM_PULL_REQUESTS) {
      expect([
        number,
        upstreamLines.some((line) => new RegExp(`#${number}\\b`).test(line)),
      ]).toEqual([number, true]);
    }
    for (const commit of UPSTREAM_COMMITS) {
      expect([commit, upstreamLines.some((line) => line.includes(commit))]).toEqual([commit, true]);
    }
  });

  it('reads every tracked text file but the allowed records, lock files and binaries', () => {
    expect(isScanned('src/sync/matcher.ts')).toBe(true);
    expect(isScanned('web/e2e/journey.spec.ts')).toBe(true);
    expect(isScanned('docs/STATUS.md')).toBe(true);
    expect(isScanned('CHANGELOG.md')).toBe(true);
    expect(isScanned('.gitignore')).toBe(true);
    expect(isScanned('docs/decisions/0001-x.md')).toBe(false);
    expect(isScanned('docs/DECISIONS.md')).toBe(false);
    expect(isScanned('package-lock.json')).toBe(false);
    expect(isScanned('web/src/app/fonts/x.woff2')).toBe(false);
  });

  it('keeps every allow-list entry real and explained', () => {
    const tracked = trackedFiles();
    for (const [entry, reason] of ALLOWED_PATHS) {
      expect(reason.length).toBeGreaterThan(20);
      expect(tracked.some((f) => (entry.endsWith('/') ? f.startsWith(entry) : f === entry))).toBe(
        true
      );
    }
  });
});
