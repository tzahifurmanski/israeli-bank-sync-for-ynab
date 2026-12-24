import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * README guard.
 *
 * The README is the project's front page, so what it shows and what it tells a stranger to run
 * must be real:
 *
 *   1. Every image it shows from the repository exists, and stays under `MAX_IMAGE_BYTES`, so
 *      the page loads fast and the tree does not fill with heavy screenshots. Remote images
 *      (the badges) are left out. `scripts/demo-screenshots.ts` regenerates the screenshots.
 *   2. Every `npm run <script>` (and `npm test`) it names is a script of the root package, or of
 *      the workspace a `--workspace` flag names.
 *   3. Its static badges agree with `package.json`: the Node.js badge with `engines.node`, the
 *      licence badge with `license`.
 *   4. The demo recording (DECISIONS #144) is on the first screen: shown before the first `##`
 *      heading with alt text that says what it shows, a looping GIF no wider than
 *      `MAX_RECORDING_WIDTH`, under its own cap `MAX_RECORDING_BYTES` instead of the
 *      screenshots' one. `scripts/demo-recording.ts` regenerates it.
 *
 * The parsers are tested on their own too, so a loosened pattern fails here even while the
 * README happens to pass. Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/readme-assets.test.ts`.
 */

const ROOT = process.cwd();
const README = 'README.md';

/** The most one README image may weigh. The demo screenshots are about 80 to 150 KB each. */
const MAX_IMAGE_BYTES = 400 * 1024;

/** The demo recording the README opens with, and what it may weigh (it is about 0.6 MB). */
const RECORDING = 'docs/images/demo.gif';
const MAX_RECORDING_BYTES = 5 * 1024 * 1024;

/** GitHub shows a README at most about this wide; a wider recording only weighs more. */
const MAX_RECORDING_WIDTH = 1400;

/** Alt text shorter than this does not say what the recording shows. */
const MIN_ALT_LENGTH = 40;

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

interface PackageJson {
  name?: string;
  license?: string;
  engines?: { node?: string };
  scripts?: Record<string, string>;
  workspaces?: string[];
}

const readPackage = (dir: string): PackageJson =>
  JSON.parse(read(path.join(dir, 'package.json'))) as PackageJson;

/**
 * Local image paths a markdown text shows: `![alt](path)`, `<img src="path">` and the first
 * candidate of `<source srcset="path …">`. A remote URL is left out; a query or anchor is
 * dropped.
 */
function imageRefs(markdown: string): string[] {
  const markdownImages = [
    ...markdown.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g),
  ];
  const htmlImages = [
    ...markdown.matchAll(/<(?:img|source)\b[^>]*?\b(?:src|srcset)\s*=\s*"([^"]+)"/gi),
  ];
  return [...markdownImages, ...htmlImages]
    .map((match) => (match[1] ?? '').trim().split(/[\s,]+/)[0] ?? '')
    .filter((ref) => ref !== '' && !/^(?:[a-z]+:)?\/\//i.test(ref) && !ref.startsWith('data:'))
    .map((ref) => ref.replace(/[?#].*$/, ''));
}

/** Each local image a markdown text shows with its alt text: `![alt](path)` and `<img>`. */
function imageAlts(markdown: string): Array<{ ref: string; alt: string }> {
  const markdownImages = [...markdown.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?/g)].map(
    (match) => ({ ref: match[2] ?? '', alt: match[1] ?? '' })
  );
  const htmlImages = [...markdown.matchAll(/<img\b[^>]*>/gi)].map((match) => ({
    ref: /\bsrc\s*=\s*"([^"]+)"/i.exec(match[0])?.[1] ?? '',
    alt: /\balt\s*=\s*"([^"]*)"/i.exec(match[0])?.[1] ?? '',
  }));
  return [...markdownImages, ...htmlImages].map(({ ref, alt }) => ({
    ref: ref.replace(/[?#].*$/, ''),
    alt: alt.trim(),
  }));
}

interface GifInfo {
  width: number;
  height: number;
  frames: number;
  /** Whether it carries the NETSCAPE2.0 looping extension. */
  loops: boolean;
}

/**
 * The size, frame count and looping of a GIF, read by walking its blocks, or null when the
 * bytes are not a well-formed GIF (wrong signature, a block cut short, no trailer).
 */
function gifInfo(bytes: Buffer): GifInfo | null {
  const signature = bytes.subarray(0, 6).toString('latin1');
  if (signature !== 'GIF89a' && signature !== 'GIF87a') return null;
  if (bytes.length < 13) return null;
  const colourTable = (packed: number): number => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  /** The offset after a run of sub-blocks starting at `at`, or -1 past the end. */
  const skipSubBlocks = (at: number): number => {
    let pos = at;
    while (pos < bytes.length) {
      const size = bytes[pos] ?? 0;
      pos += 1;
      if (size === 0) return pos;
      pos += size;
    }
    return -1;
  };
  let pos = 13 + colourTable(bytes[10] ?? 0);
  let frames = 0;
  let loops = false;
  while (pos >= 0 && pos < bytes.length) {
    const block = bytes[pos];
    if (block === 0x3b) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), frames, loops };
    }
    if (block === 0x21) {
      const label = bytes[pos + 1];
      if (
        label === 0xff &&
        bytes.subarray(pos + 3, pos + 14).toString('latin1') === 'NETSCAPE2.0'
      ) {
        loops = true;
      }
      pos = skipSubBlocks(pos + 2);
    } else if (block === 0x2c) {
      frames += 1;
      pos += 10 + colourTable(bytes[pos + 9] ?? 0) + 1; // descriptor, local table, LZW code size
      pos = skipSubBlocks(pos);
    } else {
      return null;
    }
  }
  return null;
}

interface NpmCommand {
  script: string;
  workspace: string | null;
}

/** Every `npm run <script>` and `npm test` in a text, with the workspace a flag names. */
function npmCommands(text: string): NpmCommand[] {
  return [
    ...text.matchAll(
      /\bnpm (?:run ([\w:-]+)|(test|start))\b((?:[ \t]+--workspace(?:=|[ \t]+)[^\s`'"]+)?)/g
    ),
  ].map((match) => {
    const workspace = /--workspace(?:=|[ \t]+)([^\s`'"]+)/.exec(match[3] ?? '')?.[1] ?? null;
    return { script: match[1] ?? match[2] ?? '', workspace };
  });
}

/** The directory of a workspace named by its path (`web`) or its package name. */
function workspaceDir(workspace: string): string | null {
  if (fs.existsSync(path.join(ROOT, workspace, 'package.json'))) return workspace;
  const dirs = (readPackage('.').workspaces ?? []).flatMap((pattern) =>
    pattern.endsWith('/*')
      ? fs
          .readdirSync(path.join(ROOT, pattern.slice(0, -2)))
          .map((name) => `${pattern.slice(0, -2)}/${name}`)
      : [pattern]
  );
  return (
    dirs.find(
      (dir) =>
        fs.existsSync(path.join(ROOT, dir, 'package.json')) && readPackage(dir).name === workspace
    ) ?? null
  );
}

/** What is wrong with one command, or null when its script exists where it is run. */
function commandProblem({ script, workspace }: NpmCommand): string | null {
  const dir = workspace === null ? '.' : workspaceDir(workspace);
  if (dir === null) return `npm run ${script} --workspace=${workspace}: no such workspace`;
  return readPackage(dir).scripts?.[script] === undefined
    ? `npm run ${script}: no "${script}" script in ${path.join(dir, 'package.json')}`
    : null;
}

/** The message of a shields.io static badge whose label is `label`, decoded, or null. */
function badgeMessage(markdown: string, label: string): string | null {
  const badge = new RegExp(`img\\.shields\\.io/badge/${label}-([^)\\s"]+)`).exec(markdown)?.[1];
  if (badge === undefined) return null;
  // `label-message-color`: a literal dash is written `--`, so split on the single ones.
  const parts = badge.split(/(?<!-)-(?!-)/);
  if (parts.length < 2) return null;
  // shields.io escapes: `--` is a dash, `__` an underscore, a single `_` a space.
  const message = parts
    .slice(0, -1)
    .join('-')
    .replace(/--|__|_/g, (escape) => ({ '--': '-', __: '_' })[escape] ?? ' ');
  return decodeURIComponent(message);
}

describe('README guard: the parsers', () => {
  it('finds markdown and HTML images, and leaves remote ones out', () => {
    const text = [
      '![a](docs/images/one.png) and ![b](<docs/images/two.png> "title")',
      '[![badge](https://img.shields.io/badge/x-y-blue)](LICENSE)',
      '<img src="docs/images/three.png" alt="c"> <img alt="d" src="//cdn.example/x.png">',
      '<source srcset="docs/images/four.png 2x, docs/images/five.png 1x">',
      '![e](docs/images/six.png?raw=true) ![f](data:image/png;base64,AAAA)',
    ].join('\n');
    expect(imageRefs(text)).toEqual([
      'docs/images/one.png',
      'docs/images/two.png',
      'docs/images/six.png',
      'docs/images/three.png',
      'docs/images/four.png',
    ]);
  });

  it('finds npm run commands with their workspace, and npm test', () => {
    const text = [
      '`npm run demo -- --help`, then `npm run build --workspace=web`',
      'npm run test:sync -- src/ci and npm test; npm run lint --workspace @israeli-bank-sync-for-ynab/web',
      'npm install is not a script',
    ].join('\n');
    expect(npmCommands(text)).toEqual([
      { script: 'demo', workspace: null },
      { script: 'build', workspace: 'web' },
      { script: 'test:sync', workspace: null },
      { script: 'test', workspace: null },
      { script: 'lint', workspace: '@israeli-bank-sync-for-ynab/web' },
    ]);
  });

  it('reports a script that does not exist, at the root or in a workspace', () => {
    expect(commandProblem({ script: 'demo', workspace: null })).toBeNull();
    expect(commandProblem({ script: 'dev', workspace: 'web' })).toBeNull();
    expect(commandProblem({ script: 'no-such-script', workspace: null })).toMatch(
      /no "no-such-script" script/
    );
    expect(commandProblem({ script: 'demo', workspace: 'web' })).toMatch(/no "demo" script/);
    expect(commandProblem({ script: 'build', workspace: 'no-such-workspace' })).toMatch(
      /no such workspace/
    );
  });

  it('pairs each image with its alt text', () => {
    const text = [
      '![The demo, from sync to import](docs/images/demo.gif)',
      '<img alt="A dashboard" src="docs/images/one.png?raw=true"> <img src="docs/images/two.png">',
    ].join('\n');
    expect(imageAlts(text)).toEqual([
      { ref: 'docs/images/demo.gif', alt: 'The demo, from sync to import' },
      { ref: 'docs/images/one.png', alt: 'A dashboard' },
      { ref: 'docs/images/two.png', alt: '' },
    ]);
  });

  /** A 2x1 GIF of `frames` frames (the image data is a stub: only the blocks are walked). */
  const gif = (frames: number, loop: boolean): Buffer => {
    const netscape = [0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0];
    const frame = [
      ...[0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00],
      ...[0x2c, 0, 0, 0, 0, 2, 0, 1, 0, 0],
      ...[0x02, 0x02, 0x4c, 0x01, 0x00],
    ];
    return Buffer.from([
      ...Buffer.from('GIF89a'),
      ...[2, 0, 1, 0, 0x80, 0, 0],
      ...[0, 0, 0, 255, 255, 255],
      ...(loop ? netscape : []),
      ...Array.from({ length: frames }, () => frame).flat(),
      0x3b,
    ]);
  };

  it('reads a GIF: size, frames and looping, and refuses anything else', () => {
    expect(gifInfo(gif(2, true))).toEqual({ width: 2, height: 1, frames: 2, loops: true });
    expect(gifInfo(gif(1, false))).toEqual({ width: 2, height: 1, frames: 1, loops: false });
    // A PNG, and a GIF cut short before its trailer.
    expect(gifInfo(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(gifInfo(gif(2, true).subarray(0, -1))).toBeNull();
  });

  it('decodes a static badge message', () => {
    const text =
      '![l](https://img.shields.io/badge/licence-AGPL--3.0--only-blue) ' +
      '![n](https://img.shields.io/badge/node-%3E%3D22-brightgreen)';
    expect(badgeMessage(text, 'licence')).toBe('AGPL-3.0-only');
    expect(badgeMessage(text, 'node')).toBe('>=22');
    expect(badgeMessage(text, 'coverage')).toBeNull();
  });
});

describe('README guard: README.md', () => {
  const readme = read(README);

  it(`shows only images that exist, each under ${MAX_IMAGE_BYTES / 1024} KB (the recording under its own cap)`, () => {
    const refs = imageRefs(readme);
    // Vacuity guard: the recording and the four screenshots.
    expect(refs.length).toBeGreaterThanOrEqual(5);
    const problems = refs.flatMap((ref) => {
      const file = path.resolve(ROOT, ref);
      if (!fs.existsSync(file)) return [`${ref}: missing`];
      const { size } = fs.statSync(file);
      const cap = ref === RECORDING ? MAX_RECORDING_BYTES : MAX_IMAGE_BYTES;
      return size > cap ? [`${ref}: ${Math.round(size / 1024)} KB`] : [];
    });
    expect(problems).toEqual([]);
  });

  it(`opens with the demo recording: a looping GIF, under ${MAX_RECORDING_BYTES / 1024 / 1024} MB, with alt text`, () => {
    // The first screen: everything before the first `##` heading.
    const firstScreen = readme.split(/^## /m)[0] ?? '';
    const shown = imageAlts(firstScreen).find((image) => image.ref === RECORDING);
    expect(shown).toBeDefined();
    expect(shown?.alt.length ?? 0).toBeGreaterThanOrEqual(MIN_ALT_LENGTH);
    const file = path.join(ROOT, RECORDING);
    expect(fs.existsSync(file)).toBe(true);
    const bytes = fs.readFileSync(file);
    expect(bytes.length).toBeLessThanOrEqual(MAX_RECORDING_BYTES);
    const info = gifInfo(bytes);
    expect(info).not.toBeNull();
    expect(info?.frames ?? 0).toBeGreaterThan(1);
    expect(info?.loops).toBe(true);
    expect(info?.width ?? Infinity).toBeLessThanOrEqual(MAX_RECORDING_WIDTH);
  });

  it('names only npm scripts that exist', () => {
    const commands = npmCommands(readme);
    // Vacuity guard: the demo, the app and the checks are all on the page.
    expect(commands.map((command) => command.script)).toEqual(
      expect.arrayContaining(['demo', 'app', 'build'])
    );
    expect(commands.flatMap((command) => commandProblem(command) ?? [])).toEqual([]);
  });

  it('carries a Node.js badge equal to engines.node and a licence badge equal to license', () => {
    const pkg = readPackage('.');
    const major = /^>=\s*(\d+)/.exec(pkg.engines?.node ?? '')?.[1];
    expect(major).toBeDefined();
    expect(badgeMessage(readme, 'node')).toBe(`>=${major}`);
    expect(badgeMessage(readme, 'licence')).toBe(pkg.license);
  });

  it('opens with "Is this for you?" after the recording and puts "Related projects" before setup', () => {
    const headings = [...readme.matchAll(/^## (.+)$/gm)].map((match) => match[1]?.trim());
    expect(headings[0]).toBe('Is this for you?');
    const relatedIndex = headings.indexOf('Related projects');
    const setupIndex = headings.indexOf('Real setup');
    expect(relatedIndex).toBeGreaterThan(-1);
    expect(setupIndex).toBeGreaterThan(-1);
    expect(relatedIndex).toBeLessThan(setupIndex);

    const audience = readme.split(/^## /m)[1] ?? '';
    expect(audience).toContain('Israel');
    expect(audience).toContain('YNAB');
    expect(audience).toContain('1Password');
    expect(audience).toContain('Mac');
    expect(audience).toContain('Windows');

    const related = readme.split(/^## Related projects$/m)[1]?.split(/^## /m)[0] ?? '';
    expect(related.toLowerCase()).toContain('reconcile');

    const reconcileRow = related
      .split('\n')
      .find((line) => line.startsWith('| Balance check and reconcile |'));
    expect(reconcileRow).toBeDefined();
    const cells = (reconcileRow ?? '')
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    expect(cells).toHaveLength(4);
    expect(cells[1]?.toLowerCase()).toContain('matches');
    expect(cells[2]).toBe('—');
    expect(cells[3]).toBe('—');

    expect(readme).not.toMatch(/\breconciles (each|the) account\b/i);
    expect(read('llms.txt')).not.toMatch(/\breconciles each account\b/i);
  });
});
