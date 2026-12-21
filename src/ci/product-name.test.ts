import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BANKS_NON_AFFILIATION,
  LICENCE_NOTICE,
  PRODUCT_NAME,
  PRODUCT_TAGLINE,
  REPOSITORY_URL,
  YNAB_NON_AFFILIATION,
  YNAB_TERMS_URL,
  YNAB_THIRD_PARTY_ACKNOWLEDGEMENT,
} from '../sync/product.js';
import { PRODUCT_NAME as REVIEW_SERVER_PRODUCT_NAME } from '../../mcp-servers/review/src/product.js';

/**
 * Product-name guard. The display name lives in `src/sync/product.ts`; renaming the
 * product is one edit there. This fails when a source file spells the current name out.
 *
 * The rule, kept simple: in every non-test `.ts`/`.tsx` file under `web/src`, `src`, `scripts`
 * and each MCP server's `src`, after comments are removed, the text must not contain
 * PRODUCT_NAME (case-insensitive, with the space), except in `src/sync/product.ts`. Hyphenated
 * and underscored spellings (`ynab-sync.log`, `YNAB-Sync-Credentials`, `YNAB_SYNC_*`, package
 * names) are identifiers, not display strings; the second suite below lists the ones that stay.
 *
 * Limit: comments are removed by regex, so a string that contains `//` (outside a `://` URL)
 * is read as a comment from there to the line's end, and a name after it is missed.
 *
 * The MCP servers cannot import root `src/`. The bank server carries no product name
 * (its `Server` name is `israeli-bank-sync-banks`). The review server's
 * messages do ("The Israeli Bank Sync for YNAB app is not running at …"), so it has its own constant,
 * `mcp-servers/review/src/product.ts`, the one other file allowed to spell the name, held equal to
 * PRODUCT_NAME below (DECISIONS #131). A server that starts naming the product does the same.
 */

const ROOT = process.cwd();
const OWNER = path.join('src', 'sync', 'product.ts');
/** The MCP servers' own copies (they cannot import `src/`), each held equal to PRODUCT_NAME. */
const SERVER_COPIES = new Map([
  [path.join('mcp-servers', 'review', 'src', 'product.ts'), REVIEW_SERVER_PRODUCT_NAME],
]);
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'test-support', 'e2e']);

function mcpSrcDirs(): string[] {
  const base = path.join(ROOT, 'mcp-servers');
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base)
    .map((name) => path.join('mcp-servers', name, 'src'))
    .filter((dir) => fs.existsSync(path.join(ROOT, dir)));
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) out.push(rel);
  }
  return out;
}

/** Block comments and `//` line comments removed (a `//` after a colon is a URL, kept). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function offenders(files: Map<string, string>): string[] {
  const rule = new RegExp(PRODUCT_NAME.trim().split(/\s+/).join('\\s+'), 'i');
  return [...files]
    .filter(([file]) => file !== OWNER && !SERVER_COPIES.has(file))
    .filter(([, source]) => rule.test(stripComments(source)))
    .map(([file]) => file);
}

describe('product name', () => {
  it('is quoted in docs/openapi.yaml exactly as the code builds the schema refusal', () => {
    const expected = `This session was written by a newer version of ${PRODUCT_NAME}. Update the app to open it; the file was left as it is.`;
    const yaml = fs.readFileSync(path.join(ROOT, 'docs/openapi.yaml'), 'utf8');
    expect(yaml.replace(/\s+/g, ' ')).toContain(expected);
    const code = fs.readFileSync(path.join(ROOT, 'web/src/lib/session-store.ts'), 'utf8');
    expect(code).toContain(expected.replace(PRODUCT_NAME, '${PRODUCT_NAME}'));
  });

  it('is spelled out only in src/sync/product.ts', () => {
    const roots = ['web/src', 'src', 'scripts', ...mcpSrcDirs()];
    const files = new Map(
      roots.flatMap(sourceFiles).map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')])
    );
    expect(files.has(path.join('web', 'src', 'app', 'layout.tsx'))).toBe(true);
    expect(offenders(files)).toEqual([]);
  });

  it('catches a stray literal in code, but not in a comment', () => {
    const stray = new Map([['src/x.ts', `export const t = '${PRODUCT_NAME}';`]]);
    expect(offenders(stray)).toEqual(['src/x.ts']);
    const lower = new Map([['src/x.ts', `const m = 'welcome to ${PRODUCT_NAME.toLowerCase()}';`]]);
    expect(offenders(lower)).toEqual(['src/x.ts']);
    const comment = new Map([
      ['src/x.ts', `// ${PRODUCT_NAME}\n/* ${PRODUCT_NAME} */\nconst u = 'http://x';`],
    ]);
    expect(offenders(comment)).toEqual([]);
  });

  it("keeps every MCP server's own copy equal to PRODUCT_NAME", () => {
    expect(SERVER_COPIES.size).toBeGreaterThan(0);
    for (const [file, copy] of SERVER_COPIES) {
      expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
      expect(copy).toBe(PRODUCT_NAME);
    }
  });

  it('names YNAB only after the word "for", as YNAB\'s API terms ask of an application name', () => {
    expect(PRODUCT_NAME.trim()).not.toBe('');
    // Every "YNAB" in the name is preceded by "for ": "Tools for YNAB" is allowed, "YNAB Tools" is not.
    expect(PRODUCT_NAME.replace(/\bfor YNAB\b/g, '')).not.toMatch(/YNAB|You Need A Budget/i);
    expect(PRODUCT_NAME).toMatch(/\bfor YNAB$/);
    expect(PRODUCT_TAGLINE.trim()).not.toBe('');
    expect(PRODUCT_TAGLINE).not.toMatch(/YNAB/);
  });
});

/**
 * The footer's notice (`web/src/components/app-footer.tsx`) reads its text and the source address
 * from `src/sync/product.ts`. Held equal to the documents that say the same thing, so the app,
 * the README and the manifest cannot drift.
 */
describe('the notice the app shows on every page', () => {
  const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

  it("links the repository named in package.json's repository field", () => {
    const { repository } = JSON.parse(read('package.json')) as { repository: { url: string } };
    expect(REPOSITORY_URL).toBe(repository.url.replace(/^git\+/, '').replace(/\.git$/, ''));
  });

  it("says about YNAB what the README's Disclaimer says, word for word", () => {
    expect(read('README.md')).toContain(YNAB_NON_AFFILIATION);
  });

  it('names the licence and the missing warranty, and the banks', () => {
    expect(LICENCE_NOTICE).toContain('AGPL-3.0-only');
    expect(LICENCE_NOTICE).toContain('no warranty');
    expect(BANKS_NON_AFFILIATION).toMatch(/not affiliated/i);
  });

  it("holds YNAB's third-party notice word for word, as its Terms of Service give it (DECISIONS #158)", () => {
    // Copied from https://www.ynab.com/terms, "Third-Party Applications" (last modified April 9,
    // 2026). A change here is a change to YNAB's text: read their page again, never paraphrase.
    expect(YNAB_THIRD_PARTY_ACKNOWLEDGEMENT).toBe(
      'Such OAuth Apps are not officially supported by YNAB in any way. ' +
        'Use of these OAuth Apps could introduce problems with YNAB, through its official ' +
        'support channels, will not be able to troubleshoot or fix. Please use at your own risk!'
    );
    expect(YNAB_TERMS_URL).toBe('https://www.ynab.com/terms');
  });

  it('shows the third-party notice in a gate inside the root layout', () => {
    expect(read('web/src/app/layout.tsx')).toContain('<YnabAcknowledgementGate>');
  });

  it('is rendered by the root layout and by the global error screen', () => {
    expect(read('web/src/app/layout.tsx')).toContain('<AppFooter />');
    expect(read('web/src/app/global-error.tsx')).toContain('<AppFooter />');
  });
});

/**
 * The old working name must not creep back (DECISIONS #141). Every tracked text file is
 * read, the deliberate keeps below are removed, and what is left must not spell `ynab-sync` or
 * `ynab_sync` in any case (that also covers the `@ynab-sync/` package scope).
 *
 * Two allow-lists, each entry with its reason. A path entry is a whole file, or a directory when
 * it ends in `/`. A token entry is one spelling that stays on purpose, removed from the text
 * before the check, so the rest of the file is still held to the rule.
 */
const OLD_NAME_FILES: ReadonlyMap<string, string> = new Map([
  ['docs/decisions/', 'decision records are history: they keep the names they were written with'],
  ['docs/perf/', 'dated measurements: keep the names of the time'],
  ['src/ci/product-name.test.ts', 'this guard spells the old name to forbid it'],
]);
const OLD_NAME_TOKENS: ReadonlyMap<string, string> = new Map([
  ['YNAB_SYNC_', 'the environment variables keep their prefix: installed setups set them'],
  ['YNAB-Sync-Credentials', 'the 1Password note name: an installed note is found by it'],
  ['ynab-sync.log', 'the log file name (`data/logs/ynab-sync.log`, rotated `.log.1` to `.log.4`)'],
  ['ynab-sync\\.log', 'the same file name inside a regular expression'],
  [
    'ynab-sync.config-notice.dismissed',
    'the browser storage key: a dismissed notice stays dismissed',
  ],
  [
    'ynab-sync-browser-',
    'the prefix of the worker browser profile directory in the OS temp directory',
  ],
  [
    'ynab-sync-demo',
    'the demo launcher: its temp root prefix, marker file, build sentinel and token',
  ],
]);
const OLD_NAME = /ynab[-_]sync/i;
const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|pdf|webp)$/i;

function withoutAllowedTokens(text: string): string {
  let out = text;
  for (const token of OLD_NAME_TOKENS.keys()) out = out.split(token).join('');
  return out;
}

function isAllowedFile(file: string): boolean {
  return [...OLD_NAME_FILES.keys()].some((entry) =>
    entry.endsWith('/') ? file.startsWith(entry) : file === entry
  );
}

function oldNameOffenders(files: Map<string, string>): string[] {
  return [...files]
    .filter(([file]) => !isAllowedFile(file))
    .filter(([, text]) => OLD_NAME.test(withoutAllowedTokens(text)))
    .map(([file]) => file);
}

function trackedTextFiles(): Map<string, string> {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  const out = new Map<string, string>();
  for (const file of listed.split('\0')) {
    if (file === '' || BINARY.test(file) || !fs.existsSync(path.join(ROOT, file))) continue;
    out.set(file, fs.readFileSync(path.join(ROOT, file), 'utf8'));
  }
  return out;
}

describe('the old working name', () => {
  it('is spelled in no tracked file outside the explicit allow-list', () => {
    const files = trackedTextFiles();
    expect(files.has('package.json')).toBe(true);
    expect(oldNameOffenders(files)).toEqual([]);
  });

  it('is caught in a package name, a scope, a title and a path, in any case', () => {
    const named = (text: string): string[] => oldNameOffenders(new Map([['docs/x.md', text]]));
    expect(named('"name": "ynab-sync"')).toEqual(['docs/x.md']);
    expect(named('@ynab-sync/web')).toEqual(['docs/x.md']);
    expect(named('# YNAB-Sync local app')).toEqual(['docs/x.md']);
    expect(named('/srv/ynab_sync/data')).toEqual(['docs/x.md']);
    expect(named('ynab-sync.log and ynab-sync')).toEqual(['docs/x.md']);
  });

  it('lets the deliberate keeps through, and the allow-listed files', () => {
    const named = (file: string, text: string): string[] =>
      oldNameOffenders(new Map([[file, text]]));
    expect(
      named('README.md', 'YNAB_SYNC_OP_ITEM, YNAB-Sync-Credentials, data/logs/ynab-sync.log.1')
    ).toEqual([]);
    expect(
      named('web/x.ts', "'ynab-sync.config-notice.dismissed' ynab-sync-browser- ynab-sync-demo-x")
    ).toEqual([]);
    expect(named('docs/decisions/0001-x.md', 'the ynab-sync package')).toEqual([]);
  });

  it('keeps every allow-list entry real and explained', () => {
    const tracked = [...trackedTextFiles().keys()];
    for (const reason of [...OLD_NAME_FILES.values(), ...OLD_NAME_TOKENS.values()]) {
      expect(reason.length).toBeGreaterThan(10);
    }
    for (const entry of OLD_NAME_FILES.keys()) {
      expect(tracked.some((f) => (entry.endsWith('/') ? f.startsWith(entry) : f === entry))).toBe(
        true
      );
    }
  });

  it('gives every MCP server a reported name that carries the product and does not start with YNAB', () => {
    const names: string[] = [];
    for (const dir of mcpSrcDirs()) {
      const source = fs.readFileSync(path.join(ROOT, dir, 'index.ts'), 'utf8');
      const name = /name:\s*'([^']+)'/.exec(source)?.[1];
      expect(name).toBeDefined();
      names.push(name ?? '');
    }
    expect(names).toHaveLength(2);
    for (const name of names) {
      expect(name).toMatch(/^israeli-bank-sync-[a-z]+$/);
      expect(name).not.toMatch(/^ynab/i);
    }
  });
});
