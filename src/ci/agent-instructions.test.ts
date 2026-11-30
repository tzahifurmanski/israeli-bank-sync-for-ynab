import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Agent instructions guard (DECISIONS #150).
 *
 * `AGENTS.md` is the one rule file. Claude Code reads it through `CLAUDE.md`, which imports it
 * with a line `@AGENTS.md` (Claude Code's memory docs, "Import additional files"). Without that
 * line Claude Code would load a pointer and no rules, and no other test would notice. So:
 *
 *   1. `CLAUDE.md` has a line that is exactly `@AGENTS.md`, outside fenced code. Claude Code skips
 *      code spans and fenced blocks when it parses imports, so a backticked or fenced line
 *      imports nothing.
 *   2. `AGENTS.md` has no `@path` token outside code spans and fences. Claude Code expands the
 *      imports of an imported file too, so a bare `@docs/x.md` there would load that file into
 *      every session; a path that starts with `@` stays in backticks.
 *   3. `CLAUDE.md` stays small: at most `CLAUDE_MAX_LINES` lines. It holds the import, a pointer
 *      for a reader and the few notes that concern Claude Code alone; a rule goes to `AGENTS.md`.
 *
 * Pure fs, repo root = `process.cwd()`. Run via `npm run test:sync -- src/ci/agent-instructions.test.ts`.
 */

const ROOT = process.cwd();
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The exact line that imports the rule file. */
const IMPORT_LINE = '@AGENTS.md';

/** Past this, `CLAUDE.md` has started to hold rules again. It is 13 lines today. */
const CLAUDE_MAX_LINES = 20;

/** The lines of a Markdown text that are outside fenced code blocks, with their line numbers. */
function proseLines(markdown: string): { number: number; text: string }[] {
  const out: { number: number; text: string }[] = [];
  let fence: string | null = null;
  markdown.split('\n').forEach((text, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (marker !== undefined) {
      // A fence closes on the same character, at least as many times.
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence)) fence = null;
      return;
    }
    if (fence === null) out.push({ number: index + 1, text });
  });
  return out;
}

/** A line with its code spans removed (`` `x` ``, ``` ``x`` ```). */
function withoutCodeSpans(line: string): string {
  return line.replace(/(`+)[^`]*?\1/g, '');
}

/** The line numbers of `markdown` that are exactly the import line, outside fenced code. */
function importLines(markdown: string): number[] {
  return proseLines(markdown)
    .filter(({ text }) => text.trimEnd() === IMPORT_LINE)
    .map(({ number }) => number);
}

/**
 * Every `@path` token Claude Code would read as an import: an `@` at the start of a line or after
 * whitespace, outside code spans and fences, as `line: token`.
 */
function importTokens(markdown: string): string[] {
  return proseLines(markdown).flatMap(({ number, text }) =>
    [...withoutCodeSpans(text).matchAll(/(?:^|\s)(@[^\s]+)/g)].map(
      (match) => `${number}: ${match[1] ?? ''}`
    )
  );
}

describe('CLAUDE.md imports AGENTS.md', () => {
  it('has a line that is exactly @AGENTS.md, outside code', () => {
    expect(importLines(read('CLAUDE.md'))).toHaveLength(1);
  });

  it('imports nothing else', () => {
    const [line] = importLines(read('CLAUDE.md'));
    expect(importTokens(read('CLAUDE.md'))).toEqual([`${line}: ${IMPORT_LINE}`]);
  });

  it(`stays at most ${CLAUDE_MAX_LINES} lines`, () => {
    expect(read('CLAUDE.md').trimEnd().split('\n').length).toBeLessThanOrEqual(CLAUDE_MAX_LINES);
  });
});

describe('AGENTS.md', () => {
  it('has no @path token outside code spans and fences', () => {
    expect(importTokens(read('AGENTS.md'))).toEqual([]);
  });
});

describe('the parsers', () => {
  it('find the import line only outside a fence and a code span', () => {
    // The rules themselves, so a loosened parser fails here even while the files pass.
    expect(importLines('# T\n\n@AGENTS.md\n')).toEqual([3]);
    expect(importLines('`@AGENTS.md`\n')).toEqual([]);
    expect(importLines('```\n@AGENTS.md\n```\n')).toEqual([]);
    expect(importLines('~~~md\n@AGENTS.md\n~~~\n')).toEqual([]);
    expect(importLines('see @AGENTS.md\n')).toEqual([]);
  });

  it('find a bare @path, and leave code spans, fences and addresses alone', () => {
    expect(importTokens('read @docs/x.md first')).toEqual(['1: @docs/x.md']);
    expect(importTokens('@README\nok')).toEqual(['1: @README']);
    expect(importTokens('fixtures from `@sync/test-support`, ``@a/b``')).toEqual([]);
    expect(importTokens('```\n@docs/x.md\n```\nafter')).toEqual([]);
    expect(importTokens('mail a@b.example')).toEqual([]);
  });
});
