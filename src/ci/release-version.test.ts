import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Release version guard (DECISIONS #144).
 *
 * The project has one version, and it is said in several places that nothing else ties
 * together: the changelog's topmost versioned heading, every workspace manifest, the lock file's
 * copy of each, the version each MCP server reports in its handshake (a literal in its
 * `index.ts`), and `docs/openapi.yaml`'s `info.version`. Before this guard the changelog said
 * 1.0.0 while every other place said 0.1.0. This holds them all equal to the changelog.
 *
 * The changelog is the source because a release is cut there: its heading gets the date, and
 * the manifests follow. A heading `## [Unreleased]` with no version is passed over, so the rule
 * holds in either Keep a Changelog style.
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/release-version.test.ts`.
 */

const ROOT = process.cwd();
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

interface Manifest {
  version?: unknown;
  workspaces?: unknown;
}

interface LockFile {
  version?: unknown;
  packages?: Record<string, { version?: unknown }>;
}

/** The version of the topmost `## [x.y.z]` heading, or null when there is none. */
function changelogVersion(markdown: string): string | null {
  return /^## \[(\d+\.\d+\.\d+)\]/m.exec(markdown)?.[1] ?? null;
}

/** The `version` a source passes to `new Server({ name, version })`, or null. */
function serverVersion(source: string): string | null {
  return /new Server\(\s*\{\s*name:\s*'[^']+',\s*version:\s*'([^']+)'/.exec(source)?.[1] ?? null;
}

/** `info.version` of an OpenAPI document in YAML, read from its `info:` block, or null. */
function openApiVersion(yaml: string): string | null {
  const info = /^info:\n((?:[ \t]+.*\n?)+)/m.exec(yaml)?.[1] ?? '';
  return /^[ \t]{2}version:[ \t]*['"]?([^'"\s]+)['"]?[ \t]*$/m.exec(info)?.[1] ?? null;
}

/** The workspace directories the root manifest lists (`mcp-servers/*`, `web`), expanded. */
function workspaceDirs(): string[] {
  const { workspaces } = JSON.parse(read('package.json')) as Manifest;
  const patterns = Array.isArray(workspaces) ? workspaces.map(String) : [];
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith('/*')) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs
      .readdirSync(path.join(ROOT, parent))
      .map((name) => `${parent}/${name}`)
      .filter((dir) => fs.existsSync(path.join(ROOT, dir, 'package.json')));
  });
}

/** Every place that states the project's version, with what it says. */
function statedVersions(): Array<[string, unknown]> {
  const dirs = workspaceDirs();
  const lock = JSON.parse(read('package-lock.json')) as LockFile;
  const servers = fs
    .readdirSync(path.join(ROOT, 'mcp-servers'))
    .filter((dir) => fs.existsSync(path.join(ROOT, 'mcp-servers', dir, 'src', 'index.ts')))
    .map((dir): [string, unknown] => {
      const file = `mcp-servers/${dir}/src/index.ts`;
      return [`${file} (reported)`, serverVersion(read(file))];
    });
  return [
    ['package.json', (JSON.parse(read('package.json')) as Manifest).version],
    ...dirs.map((dir): [string, unknown] => [
      `${dir}/package.json`,
      (JSON.parse(read(`${dir}/package.json`)) as Manifest).version,
    ]),
    ['package-lock.json (version)', lock.version],
    ['package-lock.json (packages[""])', lock.packages?.['']?.version],
    ...dirs.map((dir): [string, unknown] => [
      `package-lock.json (packages["${dir}"])`,
      lock.packages?.[dir]?.version,
    ]),
    ...servers,
    ['docs/openapi.yaml (info.version)', openApiVersion(read('docs/openapi.yaml'))],
  ];
}

describe('release version: the parsers', () => {
  it('reads the topmost versioned changelog heading, past an Unreleased one', () => {
    expect(
      changelogVersion('# Changelog\n\n## [1.0.0] - Unreleased\n\n## [0.9.0] - 2026-01-01\n')
    ).toBe('1.0.0');
    expect(changelogVersion('# Changelog\n\n## [Unreleased]\n\n## [2.1.3] - 2026-01-01\n')).toBe(
      '2.1.3'
    );
    expect(changelogVersion('# Changelog\n\n## [Unreleased]\n')).toBeNull();
  });

  it("reads a server's reported version, and only from its Server call", () => {
    const source = "const server = new Server(\n  {\n    name: 'x-y',\n    version: '1.2.3',\n  },";
    expect(serverVersion(source)).toBe('1.2.3');
    expect(serverVersion("const meta = { name: 'x', version: '9.9.9' };")).toBeNull();
  });

  it("reads info.version, not another block's version", () => {
    const yaml =
      'openapi: 3.1.0\ninfo:\n  title: T\n  version: 1.0.0\npaths:\n  /a:\n    version: 2\n';
    expect(openApiVersion(yaml)).toBe('1.0.0');
    expect(openApiVersion("openapi: 3.1.0\ninfo:\n  version: '4.5.6'\n")).toBe('4.5.6');
    expect(
      openApiVersion('openapi: 3.1.0\ninfo:\n  title: T\npaths:\n  version: 1.0.0\n')
    ).toBeNull();
  });
});

describe('release version: the repository', () => {
  it('has a versioned changelog heading', () => {
    expect(changelogVersion(read('CHANGELOG.md'))).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('states the changelog version in every manifest, the lock file, each MCP server and the OpenAPI document', () => {
    const version = changelogVersion(read('CHANGELOG.md'));
    const stated = statedVersions();
    // Vacuity guard: the root, web, the MCP servers (manifest, lock, reported) and the API. The
    // YNAB server's three went with it (DECISIONS #156).
    expect(stated.length).toBeGreaterThanOrEqual(1 + 4 + 2 + 4 + 3 + 1 - 3);
    expect(stated.filter(([, value]) => value !== version)).toEqual([]);
  });
});

/** The text of a `## <title>` section: from its heading to the next `## ` heading or the end. */
function markdownSection(markdown: string, title: string): string | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

describe('release procedure: the docs', () => {
  it('docs/reference/dev-process.md has a Release section listing every versioned file', () => {
    const release = markdownSection(read('docs/reference/dev-process.md'), 'Release');
    expect(release).not.toBeNull();
    const versionedFiles = new Set([
      'CHANGELOG.md',
      ...statedVersions().map(([label]) => label.replace(/ \(.*\)$/, '')),
    ]);
    for (const file of versionedFiles) {
      expect(release).toContain(file);
    }
  });

  it('the Release section states who does each step, the real-sync gate, and no private references', () => {
    const release = markdownSection(read('docs/reference/dev-process.md'), 'Release') ?? '';
    expect(release.toLowerCase()).toContain('agent');
    expect(release.toLowerCase()).toContain('maintainer');
    expect(release.toLowerCase()).toContain('real sync');
    expect(release.toLowerCase()).toContain('private reference');
  });

  it('CONTRIBUTING.md links to the Release section in docs/reference/dev-process.md', () => {
    expect(read('CONTRIBUTING.md')).toContain('docs/reference/dev-process.md#release');
  });
});
