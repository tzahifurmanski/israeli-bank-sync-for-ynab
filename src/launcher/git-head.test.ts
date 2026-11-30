import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GIT_TIMEOUT_MS,
  gitEnv,
  gitHead,
  pathsChangedBetween,
  type GitRunner,
} from './git-head.js';

/**
 * Real git, in temporary repositories: the commit `npm run app` and the web build both stamp
 * (DECISIONS #140). Every repository is made with the machine's own config ignored, so a signing
 * or hook setting there cannot break the setup.
 */

const ISOLATED_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: ISOLATED_GIT_ENV }).trim();
}

function commit(dir: string, message: string, extra: string[] = []): string {
  git(dir, ['add', '-A']);
  git(dir, [
    '-c',
    'user.name=Alex',
    '-c',
    'user.email=alex@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    ...extra,
    '-m',
    message,
  ]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  return commit(dir, 'first');
}

function write(dir: string, relative: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
  fs.writeFileSync(path.join(dir, relative), text);
}

let scratch: string;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-'));
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('gitHead with real git', () => {
  const savedGitDir = process.env.GIT_DIR;
  afterEach(() => {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
  });

  it('is the commit a repository root is checked out at', () => {
    const repo = path.join(scratch, 'repo');
    const head = makeRepo(repo);

    expect(gitHead(repo)).toBe(head);
  });

  it('follows a symlinked path to the same root (macOS temp paths are one)', () => {
    const repo = path.join(scratch, 'linked-target');
    const head = makeRepo(repo);
    const link = path.join(scratch, 'linked');
    fs.symlinkSync(repo, link);

    expect(gitHead(link)).toBe(head);
  });

  it('is null for a directory that is not in a repository (a tarball)', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-plain-'));
    try {
      expect(gitHead(plain)).toBeNull();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it("is null for a tarball unpacked inside some other repository: that commit is not this checkout's", () => {
    const outer = path.join(scratch, 'outer');
    makeRepo(outer);
    const unpacked = path.join(outer, 'unpacked-app');
    fs.mkdirSync(unpacked);

    expect(gitHead(unpacked)).toBeNull();
  });

  it('is null for a repository with no commit yet', () => {
    const empty = path.join(scratch, 'empty');
    fs.mkdirSync(empty);
    git(empty, ['init', '-q']);

    expect(gitHead(empty)).toBeNull();
  });

  it("ignores a GIT_DIR in the environment (a hook's), reading the checkout itself", () => {
    const repo = path.join(scratch, 'own');
    const head = makeRepo(repo);
    const other = path.join(scratch, 'other');
    makeRepo(other);
    process.env.GIT_DIR = path.join(other, '.git');

    expect(gitHead(repo)).toBe(head);
  });
});

describe('gitHead with an injected runner', () => {
  it('asks git once, argv only, bounded', () => {
    const calls: { args: readonly string[]; cwd: string; timeoutMs: number }[] = [];
    const run: GitRunner = (args, options) => {
      calls.push({ args, ...options });
      return { status: 0, stdout: `${scratch}\n${'c'.repeat(40)}\n` };
    };

    gitHead(scratch, run);

    expect(calls).toEqual([
      { args: ['rev-parse', '--show-toplevel', 'HEAD'], cwd: scratch, timeoutMs: GIT_TIMEOUT_MS },
    ]);
    expect(GIT_TIMEOUT_MS).toBe(5000);
  });

  it('is what git printed for HEAD when the top level is the root', () => {
    expect(gitHead(scratch, () => ({ status: 0, stdout: `${scratch}\n${'c'.repeat(40)}\n` }))).toBe(
      'c'.repeat(40)
    );
  });

  it.each([
    ['git missing, timed out or killed (no exit status)', { status: null, stdout: '' }],
    ['git failing (exit 128)', { status: 128, stdout: `${scratch}\nHEAD\n` }],
    ['no output', { status: 0, stdout: '' }],
    ['only a top level', { status: 0, stdout: `${scratch}\n` }],
    ['another top level', { status: 0, stdout: `${os.tmpdir()}\n${'c'.repeat(40)}\n` }],
    ['a top level that does not exist', { status: 0, stdout: `/no/such/dir\n${'c'.repeat(40)}\n` }],
  ])('is null on %s', (_name, result) => {
    expect(gitHead(scratch, () => result)).toBeNull();
  });
});

describe('pathsChangedBetween with real git', () => {
  // A checkout in miniature: one watched source, one file that is not watched.
  let repo: string;
  let first: string;
  let docsOnly: string;
  let sourceChange: string;
  const WATCHED = ['src', '.nvmrc', 'node_modules/.package-lock.json'];

  beforeAll(() => {
    repo = path.join(scratch, 'changes');
    fs.mkdirSync(repo);
    git(repo, ['init', '-q']);
    write(repo, 'src/app.ts', 'export const a = 1;\n');
    write(repo, 'docs/guide.md', 'one\n');
    first = commit(repo, 'first');
    write(repo, 'docs/guide.md', 'two\n');
    docsOnly = commit(repo, 'docs only');
    write(repo, 'src/app.ts', 'export const a = 2;\n');
    sourceChange = commit(repo, 'a source change');
  });

  it('is false when only unwatched files changed between the two commits', () => {
    expect(pathsChangedBetween(repo, first, docsOnly, WATCHED)).toBe(false);
  });

  it('is true when a watched file changed between them', () => {
    expect(pathsChangedBetween(repo, first, sourceChange, WATCHED)).toBe(true);
    expect(pathsChangedBetween(repo, docsOnly, sourceChange, WATCHED)).toBe(true);
  });

  it('is false for the same commit on both sides', () => {
    expect(pathsChangedBetween(repo, sourceChange, sourceChange, WATCHED)).toBe(false);
  });

  it('is null for a commit this clone does not have (it cannot tell)', () => {
    const unknown = '0123456789abcdef0123456789abcdef01234567';

    expect(pathsChangedBetween(repo, unknown, sourceChange, WATCHED)).toBeNull();
    expect(pathsChangedBetween(repo, first, unknown, WATCHED)).toBeNull();
  });

  it('is null outside a repository', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-plain-'));
    try {
      expect(pathsChangedBetween(plain, first, sourceChange, WATCHED)).toBeNull();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('pathsChangedBetween with an injected runner', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);

  it('checks both commits exist, then diffs only the watched paths, argv only, bounded', () => {
    const calls: { args: readonly string[]; cwd: string; timeoutMs: number }[] = [];
    const run: GitRunner = (args, options) => {
      calls.push({ args, ...options });
      return { status: 0, stdout: '' };
    };

    expect(pathsChangedBetween('/r', A, B, ['src', '.nvmrc'], run)).toBe(false);
    const options = { cwd: '/r', timeoutMs: GIT_TIMEOUT_MS };
    expect(calls).toEqual([
      { args: ['cat-file', '-e', `${A}^{commit}`], ...options },
      { args: ['cat-file', '-e', `${B}^{commit}`], ...options },
      { args: ['diff', '--quiet', '--end-of-options', A, B, '--', 'src', '.nvmrc'], ...options },
    ]);
  });

  it.each([
    ['a "commit" that is not a full hex id (it came over HTTP)', '--output=/tmp/x', B],
    ['an upper-case id', 'A'.repeat(40), B],
    ['a short id', 'abc1234', B],
  ])('never runs git for %s, and cannot tell', (_name, from, to) => {
    let ran = false;
    const run: GitRunner = () => {
      ran = true;
      return { status: 0, stdout: '' };
    };

    expect(pathsChangedBetween('/r', from, to, ['src'], run)).toBeNull();
    expect(ran).toBe(false);
  });

  it('cannot tell with no paths to compare', () => {
    expect(pathsChangedBetween('/r', A, B, [], () => ({ status: 0, stdout: '' }))).toBeNull();
  });

  it.each([
    ['a diff that fails', 128],
    ['a diff that never answered', null],
  ])('cannot tell on %s', (_name, status) => {
    const run: GitRunner = (args) => ({ status: args[0] === 'diff' ? status : 0, stdout: '' });

    expect(pathsChangedBetween('/r', A, B, ['src'], run)).toBeNull();
  });
});

describe('gitEnv', () => {
  it('drops every GIT_ variable and keeps the rest (git still needs PATH and HOME)', () => {
    expect(
      gitEnv({ PATH: '/bin', HOME: '/h', GIT_DIR: '/x/.git', GIT_WORK_TREE: '/x', GITHUB: 'y' })
    ).toEqual({ PATH: '/bin', HOME: '/h', GITHUB: 'y' });
  });
});
