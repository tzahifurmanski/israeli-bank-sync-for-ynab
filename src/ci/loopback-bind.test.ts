import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { LOOPBACK_HOST } from '../launcher/server-args.js';
import { agentPlist, serviceServerCommand } from '../launcher/service.js';

/**
 * Bind-address guard (docs/decisions/0068-*).
 *
 * `next dev` and `next start` listen on EVERY network interface unless given `-H`, and nothing
 * in Next lets the address be set once for both (no config option, and `HOSTNAME` is read only
 * by the standalone server). So every place that starts the server has to carry the flag
 * itself. The launcher does, through `src/launcher/server-args.ts` (unit tested). This suite
 * covers the rest, where the command is a STRING no type check can see:
 *   - `web/package.json` (`npm run dev`, `npm run start`, and so `npm run dev:web`),
 *   - `web/playwright.config.ts` (the second e2e server),
 * and any file that gains such a command later: it sweeps the repository and does not keep a
 * list of files. EVERY `next dev`/`next start` in command position is checked, flagless or not,
 * and must carry exactly one `-H` whose value is exactly the loopback address. The checker is a
 * pure function (`serverStarts`, `bindProblem`) with its own table of cases.
 *
 * What it cannot see: a server started from a command typed by hand, or one in a markdown
 * document (prose mentions these commands all the time, so markdown and `docs/` are left out).
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/loopback-bind.test.ts`.
 */

const ROOT = process.cwd();

/** Dependencies, build output, sibling checkouts, and the prose under `docs/`. */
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
  'docs',
]);

/** Where a command can live: scripts, config and workflow files. Markdown is prose. */
const COMMAND_FILE = /\.(json|ya?ml|sh|[cm]?[jt]sx?)$/;

/** This file quotes the commands it looks for. */
const THIS_FILE = 'src/ci/loopback-bind.test.ts';

/**
 * Gitignored, per-machine Claude Code settings. They hold permission patterns such as
 * `Bash(npx next build:*)`, which look like commands and are not: nothing runs them. CI never
 * has these files, so scanning them fails only on a developer's machine.
 */
const LOCAL_ONLY_FILES = new Set(['.claude/settings.json', '.claude/settings.local.json']);

/** Whether the sweep reads this file. */
function isScanned(relative: string, name: string): boolean {
  return COMMAND_FILE.test(name) && !LOCAL_ONLY_FILES.has(relative) && relative !== THIS_FILE;
}

/** Repo-relative paths of every file that can hold a command. */
function commandFiles(dir = '.'): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : commandFiles(relative);
    return entry.isFile() && isScanned(relative, entry.name) ? [relative] : [];
  });
}

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

/**
 * A server start: `next dev` / `next start` in COMMAND position, then its arguments up to the end
 * of the line, of the string it sits in, or of the command (`&&`, `;`, `|`). Command position is
 * the start of a string or line, after `npx`/`exec`/`--`, after a separator, or after `:`/`=`
 * (a YAML or config value) and an optional `VAR=value` prefix. Prose ("under `next dev` the
 * runner is simulated", "(next dev on :3141)") puts the words after a backtick, a bracket or
 * another word, and is not matched. Arguments are NOT required: a flagless start is the worst
 * case, and a directory argument may come before the flags.
 */
const SERVER_START =
  /(?:^|["']|&&|\|\||[;|:=]|\bnpx|\bbunx|\bexec|\s--)\s*(?:\w+=\S+\s+)*next\s+(?:dev|start)\b([^\n"'`;|&]*)/gm;

/** A host flag: `-H` or `--hostname` (value after `=` or in the next token), or `-H127.0.0.1`. */
const HOST_FLAG = /^(?:(?:-H|--hostname)(?:=(.*))?|-H(.+))$/;

interface Found {
  file: string;
  command: string;
}

/** The arguments of every server start in `text`, one entry per invocation. */
function serverStarts(text: string): string[] {
  return [...text.matchAll(SERVER_START)].map((match) => match[1] ?? '');
}

/**
 * Why `args` (what follows `next dev`/`next start`) does not bind to loopback, or `null`.
 * Exactly one host flag is required, and its value must be EXACTLY the loopback address: a
 * second flag may override the first, and a prefix match accepts `127.0.0.10`.
 */
function bindProblem(args: string): string | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const hosts: Array<string | undefined> = [];
  tokens.forEach((token, index) => {
    const match = HOST_FLAG.exec(token);
    if (match !== null) hosts.push(match[1] ?? match[2] ?? tokens[index + 1]);
  });
  if (hosts.length !== 1) return `${hosts.length} host flags (need exactly one)`;
  return hosts[0] === LOOPBACK_HOST ? null : `host is ${String(hosts[0])}, not ${LOOPBACK_HOST}`;
}

const files = commandFiles();

describe('which files the sweep reads', () => {
  it('skips the gitignored local Claude settings, whose permission patterns are not commands', () => {
    expect(isScanned('.claude/settings.local.json', 'settings.local.json')).toBe(false);
    expect(isScanned('.claude/settings.json', 'settings.json')).toBe(false);
  });

  it('still reads any other file next to them', () => {
    expect(isScanned('.claude/settings.shared.json', 'settings.shared.json')).toBe(true);
    expect(isScanned('web/package.json', 'package.json')).toBe(true);
  });
});

describe('the checker (pure, fed strings)', () => {
  it.each([
    ['a flagless `npx next dev` outside a package script', 'cd web && npx next dev'],
    ['a directory argument before the flags', 'npx next start web -p 3141'],
    ['two -H flags', 'next start -p 3141 -H 127.0.0.1 -H 0.0.0.0'],
    ['two -H flags, the loopback one last', 'next dev -H 0.0.0.0 -H 127.0.0.1'],
    ['a prefix of the loopback address', 'next dev -p 3141 -H 127.0.0.10'],
    ['a value that merely starts with the address', 'next dev -H 127.0.0.1.evil.example'],
    ['--hostname with a wider address', 'next start --hostname 0.0.0.0'],
    ['--hostname= with a wider address', 'next start --hostname=0.0.0.0 -p 3141'],
    ['-H with no value', 'next dev -p 3141 -H'],
    ['a port flag only', 'npx next dev -p 3160'],
  ])('flags %s', (_why, command) => {
    const starts = serverStarts(command);

    expect(starts).toHaveLength(1);
    expect(bindProblem(starts[0] ?? '')).not.toBeNull();
  });

  it.each([
    ['an npm script', '"dev": "next dev -p 3141 -H 127.0.0.1"'],
    ['npx with the flag first', 'npx next start -H 127.0.0.1 -p 3150'],
    ['a directory argument before the flags', 'next start web -p 3141 -H 127.0.0.1'],
    ['--hostname spelled out', 'next start --hostname 127.0.0.1'],
    ['--hostname=', 'next start --hostname=127.0.0.1 -p 3141'],
    [
      'a command after &&, ended by a quote',
      "command: 'cd web && npx next start -p 1 -H 127.0.0.1'",
    ],
  ])('accepts %s', (_why, command) => {
    const starts = serverStarts(command);

    expect(starts).toHaveLength(1);
    expect(bindProblem(starts[0] ?? '')).toBeNull();
  });

  it('finds every invocation in a chained command, not only the first', () => {
    const starts = serverStarts('next dev -p 1 -H 127.0.0.1 && npx next start -p 2');

    expect(starts.map(bindProblem)).toEqual([null, expect.any(String)]);
  });

  it.each([
    'under `next dev` the runner is simulated',
    '// `next start` exited with code 1',
    '(next dev on :3141) boots',
    'the next start of a job',
    'a plain `next dev` from the root',
  ])('does not mistake prose for a command: %s', (prose) => {
    expect(serverStarts(prose)).toEqual([]);
  });
});

describe("the login service's start command (DECISIONS #180)", () => {
  it('the agent runs scripts/service-start.ts, which starts the server on loopback only', () => {
    expect(agentPlist('/checkout')).toContain(
      '<string>/checkout/scripts/service-start.ts</string>'
    );
    expect(read('scripts/service-start.ts')).toContain('runServiceStart(');
    expect(read('src/launcher/service-run.ts')).toContain('serviceServerCommand(');

    const [, ...serverArgs] = serviceServerCommand('/checkout', '/node').args;

    expect(serverArgs[0]).toBe('start');
    expect(bindProblem(serverArgs.slice(1).join(' '))).toBeNull();
  });
});

describe('every command that starts the web server binds it to loopback', () => {
  it('every server start, in any scanned file, binds to exactly 127.0.0.1', () => {
    const starts: Found[] = files.flatMap((file) =>
      serverStarts(read(file)).map((command) => ({ file, command }))
    );

    // Four when this was written: two npm scripts, the second Playwright server and the triage
    // boot check. (The launcher builds its arguments in code: see the last test.)
    expect(starts.length).toBeGreaterThanOrEqual(4);
    expect(
      starts.flatMap(({ file, command }) => {
        const problem = bindProblem(command);
        return problem === null ? [] : [{ file, command, problem }];
      })
    ).toEqual([]);
  });

  it('every npm script that starts the server is covered by the sweep above', () => {
    const scripts: Found[] = files
      .filter((file) => path.basename(file) === 'package.json')
      .flatMap((file) => {
        const parsed = JSON.parse(read(file)) as { scripts?: Record<string, string> };
        return Object.values(parsed.scripts ?? {}).flatMap((command) =>
          serverStarts(command).map((args) => ({ file, command: args }))
        );
      });

    // `dev` and `start` in web/package.json.
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    expect(scripts.flatMap(({ command }) => bindProblem(command) ?? [])).toEqual([]);
  });

  it('no file spells the server arguments out as a list; the launcher uses nextStartArgs', () => {
    // A hand-written `['start', '-p', …]` is how the flag would get dropped from a spawn call.
    const ARGUMENT_LIST = /\[\s*['"`](?:dev|start)['"`]\s*,/;
    const THE_ONE_PLACE = /^src\/launcher\/server-args(\.test)?\.ts$/;
    const spelledOut = files.filter(
      (file) => !THE_ONE_PLACE.test(file) && ARGUMENT_LIST.test(read(file))
    );

    expect(spelledOut).toEqual([]);
    expect(read('scripts/app.ts')).toContain('nextStartArgs(PORT)');
    // The demo launcher starts the same server the same way (DECISIONS #129).
    expect(read('scripts/demo.ts')).toContain('nextStartArgs(port)');
  });
});
