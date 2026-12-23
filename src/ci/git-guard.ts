/**
 * The local push guard (DECISIONS #113): what `.githooks/pre-push` and
 * `.githooks/commit-msg` run through `scripts/git-guard.ts`.
 *
 * It refuses a push to `main`, and scans what a push (or a commit message) would send for secrets
 * (gitleaks, when installed) and for the owner's private denylist: one extended regex per line in
 * `<git common dir>/personal-denylist.txt`, which lives inside the git directory, so it can never
 * be committed. A finding names a place and a pattern NUMBER, never the matched text or the
 * pattern: terminal scrollback and logs must not echo a personal term.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DENYLIST_FILE = 'personal-denylist.txt';
export const SKIP_VARIABLE = 'GIT_GUARD_SKIP';
const ZERO_SHA = /^0+$/;
const PROTECTED_REF = 'refs/heads/main';

export interface PushRef {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

export interface Pattern {
  /** 1-based position among the file's active (non-blank, non-comment) lines. */
  index: number;
  regex: RegExp | null;
}

/** Where a finding is, never what it matched. */
export interface Finding {
  where: string;
  /** The denylist pattern number, or null for a finding that names none. */
  pattern: number | null;
  reason: string;
}

export interface GuardIo {
  /** Working directory: any directory inside the repository being guarded. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** The gitleaks executable; tests point it at a stand-in or at nothing. */
  gitleaksBin: string;
}

/** Parses git's pre-push stdin: `<local ref> <local sha> <remote ref> <remote sha>` per line. */
export function parsePushRefs(stdin: string): PushRef[] {
  const refs: PushRef[] = [];
  for (const line of stdin.split('\n')) {
    const [localRef, localSha, remoteRef, remoteSha, ...extra] = line.trim().split(/\s+/);
    if (!localRef || !localSha || !remoteRef || !remoteSha || extra.length > 0) continue;
    refs.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return refs;
}

export function isZeroSha(sha: string): boolean {
  return ZERO_SHA.test(sha);
}

function compile(source: string): RegExp | null {
  try {
    return new RegExp(source, 'i');
  } catch {
    // silent-ok: the caller reports an invalid pattern, by its line.
    return null;
  }
}

/** The denylist's active lines as case-insensitive regexes; an invalid one has `regex: null`. */
export function parseDenylist(text: string): Pattern[] {
  const patterns: Pattern[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '' || line.startsWith('#')) continue;
    patterns.push({ index: patterns.length + 1, regex: compile(line) });
  }
  return patterns;
}

function findingsFor(name: string, patterns: Pattern[], where: string): Finding[] {
  return patterns
    .filter((p) => p.regex?.test(name))
    .map((p) => ({ where, pattern: p.index, reason: 'denylist match' }));
}

/** Findings for each line of `text`, located as `<label> line <n>`. */
export function scanText(text: string, patterns: Pattern[], label: string): Finding[] {
  return text
    .split('\n')
    .flatMap((line, i) => findingsFor(line, patterns, `${label} line ${i + 1}`));
}

/** A single name (a branch): a finding per matching pattern. */
export function scanName(name: string, patterns: Pattern[], label: string): Finding[] {
  return findingsFor(name, patterns, label);
}

/** One finding per invalid pattern: a guard that cannot read its own list must not pass. */
export function invalidPatternFindings(patterns: Pattern[]): Finding[] {
  return patterns
    .filter((p) => p.regex === null)
    .map((p) => ({ where: 'denylist', pattern: p.index, reason: 'not a valid regex' }));
}

/**
 * A path is printed only when it is plain printable ASCII, not C-quoted by git, and matches no
 * pattern: a quoted or non-ASCII path can be a reversible encoding of a denylisted term.
 */
function isSafeToShow(file: string, patterns: Pattern[]): boolean {
  return (
    /^[\x20-\x7e]+$/.test(file) &&
    !file.startsWith('"') &&
    findingsFor(file, patterns, '').length === 0
  );
}

/**
 * The added lines of a `-U0` patch, located as `<label> <file>:<new line number>`. A path that
 * itself matches a pattern is shown as "(path hidden)": the path is a place, but it can carry
 * the term.
 */
export function scanAddedLines(patch: string, patterns: Pattern[], label: string): Finding[] {
  const findings: Finding[] = [];
  let file = '';
  let lineNo = 0;
  // `--- `/`+++ ` are headers only between a `diff ` line and that file's first `@@`; inside a
  // hunk every `+` line is added content (even `+++ x`) and every `-` line is removed content.
  let inHunk = false;
  for (const raw of patch.split('\n')) {
    if (!inHunk && raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^b\//, '');
    } else if (raw.startsWith('diff ') && !inHunk) {
      continue;
    } else if (raw.startsWith('diff ')) {
      inHunk = false;
    } else if (raw.startsWith('@@')) {
      inHunk = true;
      lineNo = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
    } else if (inHunk && raw.startsWith('+')) {
      const shown = isSafeToShow(file, patterns) ? file : '(path hidden)';
      findings.push(...findingsFor(raw.slice(1), patterns, `${label} ${shown}:${lineNo}`));
      lineNo += 1;
    }
  }
  return findings;
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  // quotePath=false: a non-ASCII path arrives as itself, not as a reversible octal escape.
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

/** The shared git directory (one per clone, shared by every worktree), absolute. */
export function gitCommonDir(cwd: string): string {
  return path.resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir']).stdout.trim());
}

/** The denylist's patterns; an absent file is an empty list. */
export function loadDenylist(cwd: string): Pattern[] {
  const file = path.join(gitCommonDir(cwd), DENYLIST_FILE);
  return fs.existsSync(file) ? parseDenylist(fs.readFileSync(file, 'utf8')) : [];
}

/**
 * The git log arguments selecting what a push of `ref` would newly send. With a known remote sha
 * it is `<remote>..<local>`; otherwise (a new branch, or a remote sha this clone lacks) every
 * commit not reachable from any remote-tracking ref.
 */
export function outgoingLogOpts(cwd: string, ref: PushRef): string[] {
  if (!isZeroSha(ref.remoteSha) && git(cwd, ['cat-file', '-e', `${ref.remoteSha}^{commit}`]).ok) {
    return [`${ref.remoteSha}..${ref.localSha}`];
  }
  return [ref.localSha, '--not', '--remotes'];
}

export function outgoingCommits(cwd: string, ref: PushRef): string[] {
  const r = git(cwd, ['rev-list', ...outgoingLogOpts(cwd, ref)]);
  return r.stdout.split('\n').filter(Boolean).reverse();
}

/**
 * Findings for the paths a commit adds or changes, read from `diff-tree --name-status -z` (NUL
 * separated, so no quoting). A deletion is skipped: removing a badly named file must be allowed.
 * A rename or copy is judged by its new name only: the old name goes away with the commit.
 * Reported as "path (hidden)" with the commit and pattern number, never the path.
 */
export function scanPaths(nameStatusZ: string, patterns: Pattern[], label: string): Finding[] {
  const tokens = nameStatusZ.split('\0');
  const findings: Finding[] = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++] ?? '';
    if (status === '') continue;
    const paths = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const names = tokens.slice(i, i + paths);
    i += paths;
    if (status.startsWith('D')) continue;
    const target = names[names.length - 1] ?? '';
    findings.push(...findingsFor(target, patterns, `${label} path (hidden)`));
  }
  return findings;
}

function scanCommits(cwd: string, ref: PushRef, patterns: Pattern[]): Finding[] {
  if (patterns.length === 0) return [];
  const findings: Finding[] = [];
  for (const sha of outgoingCommits(cwd, ref)) {
    const short = sha.slice(0, 8);
    const message = git(cwd, ['log', '-1', '--format=%B', sha]).stdout;
    findings.push(...scanText(message, patterns, `commit ${short} message`));
    const patch = git(cwd, [
      'diff-tree',
      '--no-commit-id',
      '-p',
      '-U0',
      '-r',
      '--root',
      '-m',
      '--first-parent',
      '--no-color',
      sha,
    ]).stdout;
    findings.push(...scanAddedLines(patch, patterns, `commit ${short}`));
    const names = git(cwd, [
      'diff-tree',
      '--no-commit-id',
      '--name-status',
      '-z',
      '-r',
      '-M',
      '--root',
      '-m',
      '--first-parent',
      sha,
    ]).stdout;
    findings.push(...scanPaths(names, patterns, `commit ${short}`));
  }
  return findings;
}

interface GitleaksResult {
  ran: boolean;
  leaked: boolean;
  output: string;
}

/** gitleaks over the outgoing range, when installed. Its own output is already redacted. */
function runGitleaks(io: GuardIo, ref: PushRef): GitleaksResult {
  const probe = spawnSync(io.gitleaksBin, ['version'], { cwd: io.cwd, encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return { ran: false, leaked: false, output: '' };
  const top = git(io.cwd, ['rev-parse', '--show-toplevel']).stdout.trim();
  const config = path.join(top, '.gitleaks.toml');
  const args = [
    'git',
    '--redact',
    '--no-banner',
    '--log-opts',
    outgoingLogOpts(io.cwd, ref).join(' '),
  ];
  if (fs.existsSync(config)) args.push('--config', config);
  args.push(top);
  const r = spawnSync(io.gitleaksBin, args, { cwd: top, encoding: 'utf8' });
  return { ran: true, leaked: r.status !== 0, output: `${r.stdout}${r.stderr}`.trim() };
}

function report(io: GuardIo, findings: Finding[]): void {
  for (const f of findings) {
    const which = f.pattern === null ? '' : ` (denylist pattern #${f.pattern})`;
    io.out(`  - ${f.where}: ${f.reason}${which}`);
  }
}

function skipWarning(io: GuardIo): void {
  io.out(`!! ${SKIP_VARIABLE}=1: the local guard's scans are SKIPPED. Nothing was checked.`);
}

/** pre-push: `stdin` is git's ref lines; returns the exit code. */
export function runPrePush(io: GuardIo, stdin: string): number {
  const refs = parsePushRefs(stdin);
  if (refs.some((r) => r.remoteRef === PROTECTED_REF)) {
    io.out('git-guard: refusing to push to main. Push a branch and open a pull request.');
    io.out('This refusal has no override.');
    return 1;
  }
  if (io.env[SKIP_VARIABLE] === '1') {
    skipWarning(io);
    return 0;
  }
  const patterns = loadDenylist(io.cwd);
  const findings = invalidPatternFindings(patterns);
  const gitleaksOutput: string[] = [];
  let gitleaksMissing = false;
  for (const ref of refs) {
    if (isZeroSha(ref.localSha)) continue; // deleting a remote branch sends nothing
    // Both names are scanned, and neither is ever printed: the finding says only "branch name".
    for (const name of [ref.localRef, ref.remoteRef]) {
      findings.push(
        ...scanName(name.replace(/^refs\/(heads|tags)\//, ''), patterns, 'branch name')
      );
    }
    findings.push(...scanCommits(io.cwd, ref, patterns));
    const g = runGitleaks(io, ref);
    gitleaksMissing ||= !g.ran;
    if (g.leaked) {
      findings.push({
        where: 'gitleaks (outgoing commits)',
        pattern: null,
        reason: 'secret found',
      });
      // gitleaks echoes commit messages and paths: withhold its output when it would carry a term.
      if (g.output && findingsFor(g.output, patterns, '').length === 0)
        gitleaksOutput.push(g.output);
      else if (g.output) gitleaksOutput.push('(gitleaks output withheld: it matches the denylist)');
    }
  }
  if (gitleaksMissing) {
    io.out('git-guard: gitleaks is not installed, so no secret scan ran locally (CI still scans).');
  }
  if (findings.length === 0) return 0;
  io.out('git-guard: push blocked. Nothing was sent.');
  report(io, findings);
  gitleaksOutput.filter(Boolean).forEach((o) => io.out(o));
  io.out(`To override once on purpose: ${SKIP_VARIABLE}=1 git push (never reaches main).`);
  return 1;
}

/**
 * What commit-msg scans: the whole message file EXCEPT git's own verbose-diff section.
 *
 * Comment lines are scanned, not stripped. Git removes them only when the message came from the
 * editor (`commit.cleanup` unset = `default`); with `-m` or `-F` it stores a `#` line, and a hook
 * cannot tell which happened. A miss would be a leak, a false alarm has an override. Git's own
 * template comments hold only the branch name and staged paths. A denylisted branch name, or an
 * added or changed path, is refused at push too, so a false alarm there means the push would fail
 * anyway. The one false alarm left is a staged deletion or rename-away of a denylisted path
 * (the template lists it, the push allows it): `GIT_GUARD_SKIP=1` is the way past it.
 *
 * Dropped, from the scissors line on, is the staged diff `git commit -v` appends: the scissors
 * line `<commentChar> ------------------------ >8 ------------------------` followed at once by
 * git's line `<commentChar> Do not modify or remove the line above.` Git always discards that
 * section, in every `commit.cleanup` mode (observed with default, verbatim, whitespace and
 * scissors), so it is never part of the stored message. A scissors-looking line without git's
 * follow-up line is user text and is scanned with what follows. Dropped lines become empty, so
 * reported line numbers still match the file. The comment character is `core.commentChar` when
 * it is one character, else `#` (`auto` and unset included).
 */
export function stripGitDiffSection(text: string, cwd: string): string {
  const configured = git(cwd, ['config', '--get', 'core.commentChar']).stdout.trim();
  const c = configured.length === 1 ? configured : '#';
  const scissors = `${c} ------------------------ >8 ------------------------`;
  const followUp = `${c} Do not modify or remove the line above.`;
  const lines = text.split('\n');
  let cut = false;
  return lines
    .map((line, i) => {
      cut ||= line === scissors && lines[i + 1] === followUp;
      return cut ? '' : line;
    })
    .join('\n');
}

/** commit-msg: scans the message file against the denylist. */
export function runCommitMsg(io: GuardIo, messageFile: string): number {
  if (io.env[SKIP_VARIABLE] === '1') {
    skipWarning(io);
    return 0;
  }
  const patterns = loadDenylist(io.cwd);
  const message = stripGitDiffSection(fs.readFileSync(messageFile, 'utf8'), io.cwd);
  const findings = [
    ...invalidPatternFindings(patterns),
    ...scanText(message, patterns, 'commit message'),
  ];
  if (findings.length === 0) return 0;
  io.out('git-guard: commit message blocked.');
  report(io, findings);
  io.out(`To override once on purpose: ${SKIP_VARIABLE}=1 git commit ...`);
  return 1;
}
