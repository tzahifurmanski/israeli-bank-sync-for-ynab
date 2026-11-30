import { afterAll, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DENYLIST_FILE,
  invalidPatternFindings,
  outgoingCommits,
  parseDenylist,
  parsePushRefs,
  runCommitMsg,
  runPrePush,
  scanAddedLines,
  type GuardIo,
} from './git-guard.js';

/**
 * The local push guard (DECISIONS #113). Every test builds its own throwaway git
 * repository under the OS temp dir (with its own identity), never this one. The denylist terms
 * are invented.
 */

const ROOT = process.cwd();
const ZERO = '0'.repeat(40);
const TERM = 'zorblax';
const OTHER_TERM = 'quuxington';
const NO_GITLEAKS = path.join(os.tmpdir(), 'git-guard-no-such-gitleaks-binary');

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid', ...args],
    { cwd, encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
  return r.stdout.trim();
}

interface Repo {
  dir: string;
  gitDir: string;
}

/** A repository with one clean commit on `main`, standing in for the published history. */
function makeRepo(): Repo {
  const dir = mkdtemp('git-guard-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'nothing to see\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return { dir, gitDir: path.join(dir, '.git') };
}

function commitFile(repo: Repo, file: string, content: string, message = 'add file'): string {
  fs.writeFileSync(path.join(repo.dir, file), content);
  git(repo.dir, 'add', file);
  git(repo.dir, 'commit', '-q', '-m', message);
  return git(repo.dir, 'rev-parse', 'HEAD');
}

function setDenylist(repo: Repo, text: string): void {
  fs.writeFileSync(path.join(repo.gitDir, DENYLIST_FILE), text);
}

let lines: string[] = [];
beforeEach(() => {
  lines = [];
});

function io(repo: Repo, over: Partial<GuardIo> = {}): GuardIo {
  return {
    cwd: repo.dir,
    env: {},
    out: (l) => lines.push(l),
    gitleaksBin: NO_GITLEAKS,
    ...over,
  };
}

const output = (): string => lines.join('\n');

function pushLine(ref: string, localSha: string, remoteSha = ZERO, remoteRef = ref): string {
  return `${ref} ${localSha} ${remoteRef} ${remoteSha}\n`;
}

describe('parsePushRefs', () => {
  it('reads one ref per line and ignores blank or malformed lines', () => {
    const refs = parsePushRefs(`refs/heads/a aaa refs/heads/b bbb\n\nnot four fields\n`);
    expect(refs).toEqual([
      { localRef: 'refs/heads/a', localSha: 'aaa', remoteRef: 'refs/heads/b', remoteSha: 'bbb' },
    ]);
  });
});

describe('parseDenylist', () => {
  it('ignores blanks and comments and numbers the active lines', () => {
    const patterns = parseDenylist(`# comment\n\n  \n${TERM}\n#${OTHER_TERM}\r\n${OTHER_TERM}\n`);
    expect(patterns.map((p) => p.index)).toEqual([1, 2]);
    expect(patterns[0]?.regex?.test(TERM.toUpperCase())).toBe(true);
  });

  it('marks an invalid regex, and that is a finding', () => {
    const patterns = parseDenylist('(unclosed\n');
    expect(patterns[0]?.regex).toBeNull();
    expect(invalidPatternFindings(patterns)).toHaveLength(1);
  });
});

describe('scanAddedLines', () => {
  it('reports the new-file line number of an added line, not a context or removed line', () => {
    const patch = [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,0 +5,2 @@',
      '+clean',
      `+has ${TERM} inside`,
      '@@ -9 +20 @@',
      `-removed ${TERM}`,
    ].join('\n');
    const found = scanAddedLines(patch, parseDenylist(TERM), 'c');
    expect(found).toEqual([{ where: 'c f.txt:6', pattern: 1, reason: 'denylist match' }]);
  });

  it('hides a path that itself matches', () => {
    const patch = `+++ b/${TERM}.txt\n@@ -0,0 +1 @@\n+${TERM}\n`;
    const [f] = scanAddedLines(patch, parseDenylist(TERM), 'c');
    expect(f?.where).toBe('c (path hidden):1');
  });
});

describe('scanAddedLines hunk state', () => {
  const patterns = parseDenylist(TERM);

  it('scans an added line that starts with "++ " and keeps the file and numbering', () => {
    const patch = [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,0 +3,3 @@',
      '+one',
      `+++ ${TERM}`,
      `+after ${TERM}`,
    ].join('\n');
    const found = scanAddedLines(patch, patterns, 'c');
    expect(found.map((f) => f.where)).toEqual(['c f.txt:4', 'c f.txt:5']);
  });

  it('is not disturbed by a removed line that starts with "-- "', () => {
    const patch = [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -4,2 +4 @@',
      '--- removed',
      `-- removed ${TERM}`,
      `+new ${TERM}`,
    ].join('\n');
    expect(scanAddedLines(patch, patterns, 'c').map((f) => f.where)).toEqual(['c f.txt:4']);
  });

  it('takes the next file header after a new diff line', () => {
    const patch = [
      'diff --git a/a.txt b/a.txt',
      '+++ b/a.txt',
      '@@ -0,0 +1 @@',
      '+++ x',
      'diff --git a/b.txt b/b.txt',
      '+++ b/b.txt',
      '@@ -0,0 +7 @@',
      `+${TERM}`,
    ].join('\n');
    expect(scanAddedLines(patch, patterns, 'c').map((f) => f.where)).toEqual(['c b.txt:7']);
  });
});

describe('outgoing range', () => {
  it('is remote..local when the remote sha is known, and everything unpublished otherwise', () => {
    const repo = makeRepo();
    const base = git(repo.dir, 'rev-parse', 'HEAD');
    const a = commitFile(repo, 'a.txt', 'a\n');
    const b = commitFile(repo, 'b.txt', 'b\n');
    const ref = { localRef: 'refs/heads/x', localSha: b, remoteRef: 'refs/heads/x', remoteSha: a };
    expect(outgoingCommits(repo.dir, ref)).toEqual([b]);
    // New branch: no remote-tracking refs exist, so all three commits are unpublished.
    expect(outgoingCommits(repo.dir, { ...ref, remoteSha: ZERO })).toEqual([base, a, b]);
    // A remote sha this clone does not have falls back to the same rule.
    expect(outgoingCommits(repo.dir, { ...ref, remoteSha: 'f'.repeat(40) })).toEqual([base, a, b]);
  });

  it('excludes commits already on a remote-tracking ref', () => {
    const repo = makeRepo();
    git(repo.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const a = commitFile(repo, 'a.txt', 'a\n');
    const ref = {
      localRef: 'refs/heads/x',
      localSha: a,
      remoteRef: 'refs/heads/x',
      remoteSha: ZERO,
    };
    expect(outgoingCommits(repo.dir, ref)).toEqual([a]);
  });
});

describe('pre-push', () => {
  it('refuses a push to main with no override', () => {
    const repo = makeRepo();
    const sha = git(repo.dir, 'rev-parse', 'HEAD');
    const stdin = pushLine('refs/heads/work', sha, ZERO, 'refs/heads/main');
    expect(runPrePush(io(repo), stdin)).toBe(1);
    expect(output()).toContain('refusing to push to main');
    lines = [];
    expect(runPrePush(io(repo, { env: { GIT_GUARD_SKIP: '1' } }), stdin)).toBe(1);
    expect(output()).toContain('no override');
  });

  it('allows deleting a remote branch, even one whose name matches the denylist', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const stdin = pushLine('(delete)', ZERO, 'a'.repeat(40), `refs/heads/old-${TERM}`);
    expect(runPrePush(io(repo), stdin)).toBe(0);
    expect(output()).not.toContain('blocked');
  });

  it('passes a clean branch', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'ok.txt', 'fine\n', 'clean message');
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(0);
  });

  it('blocks a denylist term in an added line, naming file, line and pattern number only', () => {
    const repo = makeRepo();
    setDenylist(repo, `# private\n\n${OTHER_TERM}\n${TERM.toUpperCase().slice(0, 3)}[a-z]+x\n`);
    const sha = commitFile(repo, 'notes.txt', `one\ntwo ${TERM}\n`);
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(1);
    expect(output()).toContain('notes.txt:2');
    expect(output()).toContain('pattern #2');
    expect(output()).not.toContain(TERM);
    expect(output()).not.toContain('[a-z]');
  });

  it('ignores a term on a removed line', () => {
    const repo = makeRepo();
    commitFile(repo, 'n.txt', `${TERM}\n`, 'seed');
    git(repo.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'n.txt', 'gone\n', 'scrub');
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(0);
  });

  it('blocks a denylist term in a commit message', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'a.txt', 'a\n', `fix for ${TERM}\n\nsecond line`);
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(1);
    expect(output()).toMatch(/commit [0-9a-f]{8} message line 1/);
    expect(output()).not.toContain(TERM);
  });

  it('blocks a denylist term in the branch name', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'a.txt', 'a\n');
    expect(runPrePush(io(repo), pushLine(`refs/heads/fix-${TERM}`, sha))).toBe(1);
    expect(output()).toContain('branch name');
    expect(output()).not.toContain(TERM);
  });

  it('scans the LOCAL ref name too, so term:clean is blocked and the name is not printed', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'a.txt', 'a\n');
    const stdin = pushLine(`refs/heads/fix-${TERM}`, sha, ZERO, 'refs/heads/clean');
    expect(runPrePush(io(repo), stdin)).toBe(1);
    expect(output()).toContain('branch name');
    expect(output()).not.toContain(TERM);
    expect(output()).not.toContain('refs/heads');
  });

  it('skips silently when there is no denylist file', () => {
    const repo = makeRepo();
    const sha = commitFile(repo, 'a.txt', `${TERM}\n`);
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(0);
  });

  it('blocks on an unreadable pattern rather than passing unscanned', () => {
    const repo = makeRepo();
    setDenylist(repo, '(unclosed\n');
    const sha = commitFile(repo, 'a.txt', 'a\n');
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(1);
    expect(output()).toContain('pattern #1');
  });

  it('shares the denylist between worktrees through the git common dir', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const wt = path.join(mkdtemp('git-guard-wt-'), 'wt');
    git(repo.dir, 'worktree', 'add', '-q', '-b', 'side', wt);
    fs.writeFileSync(path.join(wt, 'w.txt'), `${TERM}\n`);
    git(wt, 'add', 'w.txt');
    git(wt, 'commit', '-q', '-m', 'in worktree');
    const sha = git(wt, 'rev-parse', 'HEAD');
    const wtRepo = { dir: wt, gitDir: repo.gitDir };
    expect(runPrePush(io(wtRepo), pushLine('refs/heads/side', sha))).toBe(1);
  });

  it('GIT_GUARD_SKIP=1 warns loudly and proceeds past a finding', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, 'a.txt', `${TERM}\n`);
    const code = runPrePush(
      io(repo, { env: { GIT_GUARD_SKIP: '1' } }),
      pushLine('refs/heads/f', sha)
    );
    expect(code).toBe(0);
    expect(output()).toContain('SKIPPED');
  });

  it('warns once and continues when gitleaks is not installed', () => {
    const repo = makeRepo();
    const sha = commitFile(repo, 'a.txt', 'a\n');
    expect(runPrePush(io(repo), pushLine('refs/heads/feat', sha))).toBe(0);
    expect(lines.filter((l) => l.includes('gitleaks is not installed'))).toHaveLength(1);
  });

  describe('with a gitleaks stand-in', () => {
    function standIn(exit: number, text = ''): { bin: string; argsFile: string } {
      const dir = mkdtemp('git-guard-fake-');
      const argsFile = path.join(dir, 'args.txt');
      const bin = path.join(dir, 'gitleaks');
      fs.writeFileSync(
        bin,
        `#!/bin/sh\nif [ "$1" = version ]; then echo 8.0.0; exit 0; fi\necho "$@" > "${argsFile}"\n${text ? `echo "${text}"\n` : ''}exit ${exit}\n`
      );
      fs.chmodSync(bin, 0o755);
      return { bin, argsFile };
    }

    it('scans exactly the outgoing range with the repo config and redaction', () => {
      const repo = makeRepo();
      fs.writeFileSync(path.join(repo.dir, '.gitleaks.toml'), 'title = "t"\n');
      const a = commitFile(repo, 'a.txt', 'a\n');
      const b = commitFile(repo, 'b.txt', 'b\n');
      const fake = standIn(0);
      const code = runPrePush(io(repo, { gitleaksBin: fake.bin }), pushLine('refs/heads/x', b, a));
      expect(code).toBe(0);
      const args = fs.readFileSync(fake.argsFile, 'utf8');
      expect(args).toContain(`--log-opts ${a}..${b}`);
      expect(args).toContain('--redact');
      expect(args).toContain('.gitleaks.toml');
      expect(output()).not.toContain('not installed');
    });

    it('names no ref when gitleaks reports and the branch name matches', () => {
      const repo = makeRepo();
      setDenylist(repo, `${TERM}\n`);
      const sha = commitFile(repo, 'a.txt', 'a\n');
      const fake = standIn(1, `leak in ${TERM} file`);
      const stdin = pushLine(`refs/heads/${TERM}-local`, sha, ZERO, `refs/heads/${TERM}-remote`);
      expect(runPrePush(io(repo, { gitleaksBin: fake.bin }), stdin)).toBe(1);
      expect(output()).toContain('secret found');
      expect(output()).toContain('branch name');
      expect(output()).not.toContain(TERM);
      expect(output()).not.toContain('refs/heads');
    });

    it('blocks when gitleaks reports a finding', () => {
      const repo = makeRepo();
      const sha = commitFile(repo, 'a.txt', 'a\n');
      const fake = standIn(1);
      const code = runPrePush(io(repo, { gitleaksBin: fake.bin }), pushLine('refs/heads/x', sha));
      expect(code).toBe(1);
      expect(output()).toContain('secret found');
    });
  });
});

describe('commit-msg', () => {
  function messageFile(text: string): string {
    const file = path.join(mkdtemp('git-guard-msg-'), 'COMMIT_EDITMSG');
    fs.writeFileSync(file, text);
    return file;
  }

  it('blocks a denylist term and never echoes it', () => {
    const repo = makeRepo();
    setDenylist(repo, `${OTHER_TERM}\n${TERM}\n`);
    expect(runCommitMsg(io(repo), messageFile(`subject\n\nbody ${TERM}\n`))).toBe(1);
    expect(output()).toContain('commit message line 3');
    expect(output()).toContain('pattern #2');
    expect(output()).not.toContain(TERM);
  });

  /**
   * The message file git hands the hook for `git commit -v` (the editor copies it and aborts).
   * Hermetic: no ambient config, identity, HOME or editor. Git checks the identity BEFORE it
   * starts the editor, so without one it aborts and no template exists (the CI runner has none).
   */
  function verboseTemplate(repo: Repo, extraConfig: string[] = []): string {
    const dir = mkdtemp('git-guard-tpl-');
    const captured = path.join(dir, 'captured');
    const editor = path.join(dir, 'editor.sh');
    fs.writeFileSync(editor, `#!/bin/sh\ncp "$1" "${captured}"\nexit 1\n`);
    fs.chmodSync(editor, 0o755);
    const args = extraConfig.flatMap((c) => ['-c', c]);
    const r = spawnSync('git', [...args, 'commit', '-v', '-q', '-a'], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Guard Test',
        GIT_AUTHOR_EMAIL: 'guard@example.invalid',
        GIT_COMMITTER_NAME: 'Guard Test',
        GIT_COMMITTER_EMAIL: 'guard@example.invalid',
        GIT_EDITOR: editor,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    });
    if (!fs.existsSync(captured)) {
      const version = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim();
      throw new Error(
        `git commit -v produced no template (${version}, exit ${r.status}): ${r.stderr}`
      );
    }
    return captured;
  }

  const SCISSORS = '# ------------------------ >8 ------------------------';

  it('scans comment lines: git -m and -F store a "#" line, so it is a finding', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    expect(runCommitMsg(io(repo), messageFile(`#${TERM} foo\n`))).toBe(1);
    expect(runCommitMsg(io(repo), messageFile(`subject\n\n# ${TERM}\n`))).toBe(1);
    expect(output()).not.toContain(TERM);
  });

  it("drops git's own verbose-diff section: a removed term below the scissors is allowed", () => {
    const repo = makeRepo();
    commitFile(repo, 'n.txt', `${TERM}\n`, 'seed');
    setDenylist(repo, `${TERM}\n`);
    fs.writeFileSync(path.join(repo.dir, 'n.txt'), 'gone\n');
    const file = verboseTemplate(repo);
    const text = fs.readFileSync(file, 'utf8');
    // Pin the two lines git writes, so a reworded git fails here and not silently.
    expect(text).toContain(`${SCISSORS}\n# Do not modify or remove the line above.\n`);
    expect(text).toContain(`-${TERM}`);
    expect(runCommitMsg(io(repo), file)).toBe(0);
    // Under every cleanup mode git still writes (and then drops) the same section.
    for (const mode of ['verbatim', 'whitespace', 'scissors']) {
      const f = verboseTemplate(repo, [`commit.cleanup=${mode}`]);
      expect(runCommitMsg(io(repo), f)).toBe(0);
    }
  });

  it('follows core.commentChar for the scissors section', () => {
    const repo = makeRepo();
    commitFile(repo, 'n.txt', `${TERM}\n`, 'seed');
    setDenylist(repo, `${TERM}\n`);
    git(repo.dir, 'config', 'core.commentChar', ';');
    fs.writeFileSync(path.join(repo.dir, 'n.txt'), 'gone\n');
    const file = verboseTemplate(repo);
    expect(fs.readFileSync(file, 'utf8')).toContain('; ------------------------ >8 ---');
    expect(runCommitMsg(io(repo), file)).toBe(0);
  });

  it('does not let a scissors-looking line typed by the user hide what follows', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    expect(runCommitMsg(io(repo), messageFile(`s\n${SCISSORS}\n${TERM}\n`))).toBe(1);
    const other = `s\n${SCISSORS}\n# something else\n${TERM}\n`;
    expect(runCommitMsg(io(repo), messageFile(other))).toBe(1);
  });

  it("blocks a term in git's template comment lines (the branch name) without echoing it", () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    git(repo.dir, 'checkout', '-q', '-b', `fix-${TERM}`);
    fs.writeFileSync(path.join(repo.dir, 'base.txt'), 'changed\n');
    const file = verboseTemplate(repo);
    expect(runCommitMsg(io(repo), file)).toBe(1);
    expect(output()).toContain('pattern #1');
    expect(output()).not.toContain(TERM);
  });

  it('passes a clean message, and passes with no denylist file', () => {
    const repo = makeRepo();
    expect(runCommitMsg(io(repo), messageFile(`${TERM}\n`))).toBe(0);
    setDenylist(repo, `${TERM}\n`);
    expect(runCommitMsg(io(repo), messageFile('fine\n'))).toBe(0);
  });

  it('honours GIT_GUARD_SKIP=1 with a warning', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    expect(runCommitMsg(io(repo, { env: { GIT_GUARD_SKIP: '1' } }), messageFile(`${TERM}\n`))).toBe(
      0
    );
    expect(output()).toContain('SKIPPED');
  });
});

describe('paths in a push', () => {
  const HEB = 'שלום';
  const octal = (name: string): string =>
    [...Buffer.from(name, 'utf8')].map((b) => `\\${b.toString(8)}`).join('');
  const push = (repo: Repo, sha: string): number =>
    runPrePush(io(repo), pushLine('refs/heads/feat', sha));
  const published = (repo: Repo): void => {
    git(repo.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  };

  it('hides a non-ASCII path in a content finding, escaped or not', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, `${HEB}.txt`, `a ${TERM}\n`);
    expect(push(repo, sha)).toBe(1);
    expect(output()).toContain('(path hidden):1');
    expect(output()).not.toContain(HEB);
    expect(output()).not.toContain(octal(HEB));
    expect(output()).not.toContain(TERM);
  });

  it('blocks a term inside a non-ASCII file name and prints neither', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, `${HEB}-${TERM}.txt`, 'clean\n');
    expect(push(repo, sha)).toBe(1);
    expect(output()).toContain('path (hidden)');
    for (const bad of [HEB, octal(HEB), TERM]) expect(output()).not.toContain(bad);
  });

  it('hides a C-quoted header path', () => {
    const patch = `+++ "b/\\327\\251.txt"\n@@ -0,0 +1 @@\n+${TERM}\n`;
    const [f] = scanAddedLines(patch, parseDenylist(TERM), 'c');
    expect(f?.where).toBe('c (path hidden):1');
  });

  it('blocks a clean-content file whose name has the term', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    const sha = commitFile(repo, `notes-${TERM}.txt`, 'nothing\n');
    expect(push(repo, sha)).toBe(1);
    expect(output()).toMatch(
      /commit [0-9a-f]{8} path \(hidden\): denylist match \(denylist pattern #1\)/
    );
    expect(output()).not.toContain(TERM);
    expect(output()).not.toContain('notes-');
  });

  it('blocks an empty new file and a binary file with the term in the path', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    expect(push(repo, commitFile(repo, `${TERM}-empty`, ''))).toBe(1);
    const bin = path.join(repo.dir, `${TERM}.bin`);
    fs.writeFileSync(bin, Buffer.from([0, 1, 2, 0, 255]));
    git(repo.dir, 'add', '.');
    git(repo.dir, 'commit', '-q', '-m', 'binary');
    lines = [];
    expect(push(repo, git(repo.dir, 'rev-parse', 'HEAD'))).toBe(1);
    expect(output()).not.toContain(TERM);
  });

  it('blocks a pure rename to a term name, allows a rename away and a deletion', () => {
    const repo = makeRepo();
    setDenylist(repo, `${TERM}\n`);
    commitFile(repo, 'plain.txt', 'some content that is long enough to be a rename\n');
    published(repo);
    git(repo.dir, 'mv', 'plain.txt', `${TERM}.txt`);
    git(repo.dir, 'commit', '-q', '-m', 'rename in');
    const renamedIn = git(repo.dir, 'rev-parse', 'HEAD');
    expect(push(repo, renamedIn)).toBe(1);
    expect(output()).toContain('path (hidden)');
    expect(output()).not.toContain(TERM);
    published(repo);
    git(repo.dir, 'mv', `${TERM}.txt`, 'plain2.txt');
    git(repo.dir, 'commit', '-q', '-m', 'rename away');
    expect(push(repo, git(repo.dir, 'rev-parse', 'HEAD'))).toBe(0);
    commitFile(repo, `${TERM}-x.txt`, 'x\n');
    published(repo);
    git(repo.dir, 'rm', '-q', `${TERM}-x.txt`);
    git(repo.dir, 'commit', '-q', '-m', 'delete it');
    expect(push(repo, git(repo.dir, 'rev-parse', 'HEAD'))).toBe(0);
  });
});

describe('the shims without node_modules', () => {
  const run = (
    hook: string,
    env: NodeJS.ProcessEnv,
    input: string
  ): ReturnType<typeof spawnSync> => {
    const repo = makeRepo();
    return spawnSync('sh', [path.join(ROOT, '.githooks', hook), 'arg'], {
      cwd: repo.dir,
      input,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    });
  };
  const line = (remote: string): string => `refs/heads/x ${'1'.repeat(40)} ${remote} ${ZERO}\n`;

  it('block with a message when node_modules is missing', () => {
    const r = run('pre-push', {}, line('refs/heads/feat'));
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toContain('npm install');
  });

  it('GIT_GUARD_SKIP=1 warns and allows a branch push', () => {
    const r = run('pre-push', { GIT_GUARD_SKIP: '1' }, line('refs/heads/feat'));
    expect(r.status).toBe(0);
    expect(String(r.stderr)).toContain('SKIPPED');
  });

  it('GIT_GUARD_SKIP=1 still refuses main', () => {
    const r = run('pre-push', { GIT_GUARD_SKIP: '1' }, line('refs/heads/main'));
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toContain('refusing to push to main');
  });

  it('commit-msg honours GIT_GUARD_SKIP=1 too', () => {
    expect(run('commit-msg', { GIT_GUARD_SKIP: '1' }, '').status).toBe(0);
    expect(run('commit-msg', {}, '').status).toBe(1);
  });
});

describe('the tracked hooks', () => {
  const tracked = spawnSync('git', ['ls-files', '-s', '.githooks'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).stdout;

  it.each(['pre-push', 'commit-msg'])(
    '%s is tracked as 100755 and calls the shared script',
    (hook) => {
      expect(tracked).toMatch(new RegExp(`^100755 \\w+ 0\\t\\.githooks/${hook}$`, 'm'));
      const text = fs.readFileSync(path.join(ROOT, '.githooks', hook), 'utf8');
      expect(text.startsWith('#!/bin/sh')).toBe(true);
      expect(text).toContain(`scripts/git-guard.ts ${hook}`);
    }
  );
});
