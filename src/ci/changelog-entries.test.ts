import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  ENTRIES_DIR,
  ENTRIES_README,
  entryProblem,
  releaseChangelog,
  renderEntries,
  UNRELEASED,
} from './changelog-entries.js';

/**
 * Changelog entry guard (DECISIONS #gh-122). Every pull request used to add its line at the top of
 * the same section of `CHANGELOG.md`, so any two open ones were in conflict. An entry is a file of
 * its own now, and this suite refuses a line that goes back into the shared document.
 *
 * Run via `npm run test:sync -- src/ci/changelog-entries.test.ts`.
 */
const ROOT = process.cwd();
const changelog = (): string => fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');

describe('changelog entries: the rules', () => {
  it('takes a list in a file named after its ticket and kind', () => {
    const text = '- One thing,\n  on two lines.\n  - A detail.\n- Another.\n';
    expect(entryProblem({ file: '82.added.md', text })).toBeNull();
    expect(entryProblem({ file: '82-sync-screen.fixed.md', text })).toBeNull();
  });

  it.each(['82.md', '82.new.md', 'Added.added.md', '82.added.txt', '82_a.added.md'])(
    'refuses the name %s',
    (file) => {
      expect(entryProblem({ file, text: '- One.\n' })).toMatch(/name it <ticket>\.<kind>\.md/);
    }
  );

  it.each([
    ['prose', 'One.\n'],
    ['a heading', '### Added\n\n- One.\n'],
    ['a blank line', '- One.\n\n- Two.\n'],
    ['no newline at the end', '- One.'],
    ['nothing', ''],
  ])('refuses %s', (_what, text) => {
    expect(entryProblem({ file: '82.added.md', text })).toMatch(/must be a list/);
  });

  it('prints the kinds in their order and the newest ticket first', () => {
    expect(
      renderEntries([
        { file: 'earlier.fixed.md', text: '- Oldest.\n' },
        { file: '9.fixed.md', text: '- Nine.\n' },
        { file: '82.fixed.md', text: '- Eighty-two.\n' },
        { file: '81.added.md', text: '- New.\n' },
      ])
    ).toBe('### Added\n\n- New.\n\n### Fixed\n\n- Eighty-two.\n- Nine.\n- Oldest.\n');
  });
});

describe('changelog entries: a release', () => {
  const before = `# Changelog\n\n${UNRELEASED}\n## [1.0.0] - 2026-11-30\n\nFirst.\n`;
  const entries = [{ file: '82.added.md', text: '- Costs $& and $1.\n' }];
  const at = { version: '1.1.0', date: '2027-01-02' };

  it('puts the entries under a heading of their own, as they are', () => {
    expect(releaseChangelog(before, entries, at)).toBe(
      `# Changelog\n\n${UNRELEASED}\n## [1.1.0] - 2027-01-02\n\n### Added\n\n- Costs $& and $1.\n\n` +
        '## [1.0.0] - 2026-11-30\n\nFirst.\n'
    );
  });

  it('refuses a version that is none or was released, and a release of nothing', () => {
    expect(() => releaseChangelog(before, entries, { ...at, version: '1.1' })).toThrow(/x\.y\.z/);
    expect(() => releaseChangelog(before, entries, { ...at, version: '1.0.0' })).toThrow(
      /released already/
    );
    expect(() => releaseChangelog(before, [], at)).toThrow(/no entry/);
    expect(() => releaseChangelog('# Changelog\n', entries, at)).toThrow(/no Unreleased section/);
  });
});

describe('changelog entries: the repository', () => {
  it('has only well-formed entries', () => {
    const files = fs.readdirSync(path.join(ROOT, ENTRIES_DIR));
    expect(files).toContain(ENTRIES_README);
    const problems = files
      .filter((file) => file !== ENTRIES_README)
      .flatMap(
        (file) =>
          entryProblem({
            file,
            text: fs.readFileSync(path.join(ROOT, ENTRIES_DIR, file), 'utf8'),
          }) ?? []
      );
    expect(problems).toEqual([]);
  });

  it('keeps unreleased changes out of CHANGELOG.md', () => {
    // A line here is what puts pull requests in conflict. Move it to changelog.d/<ticket>.<kind>.md.
    const text = changelog();
    const start = text.indexOf('## [Unreleased]');
    expect(text.slice(start, text.indexOf('\n## [', start) + 1)).toBe(`${UNRELEASED}\n`);
  });
});
