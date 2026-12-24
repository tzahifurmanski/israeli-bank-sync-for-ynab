/**
 * Changelog entries, one file per change (DECISIONS #gh-122): the pure half of
 * `scripts/changelog.ts`, shared with its guard, `changelog-entries.test.ts`.
 *
 * A change adds `changelog.d/<ticket>.<kind>.md` instead of a line in `CHANGELOG.md`, so two pull
 * requests never edit the same lines. A release collects the files under its own heading.
 */

export const ENTRIES_DIR = 'changelog.d';
/** Says what the directory is for, and keeps it there when a release has emptied it. */
export const ENTRIES_README = 'README.md';

/** Keep a Changelog's sections, in the order a release prints them. */
export const KINDS = ['added', 'changed', 'deprecated', 'removed', 'fixed', 'security'] as const;
type Kind = (typeof KINDS)[number];

export interface Entry {
  file: string;
  text: string;
}

/** All that `CHANGELOG.md` says about what is not released yet. */
export const UNRELEASED =
  '## [Unreleased]\n\n' +
  'What changed since the last release is in [changelog.d/](changelog.d/), one file per change.\n' +
  '`npm run changelog` prints it.\n';

const FILE = new RegExp(`^[a-z0-9]+(?:-[a-z0-9]+)*\\.(${KINDS.join('|')})\\.md$`);

function kindOf(file: string): Kind | undefined {
  const name = FILE.exec(file)?.[1];
  return KINDS.find((kind) => kind === name);
}

/** What is wrong with an entry, or null. */
export function entryProblem({ file, text }: Entry): string | null {
  if (kindOf(file) === undefined) {
    return `${file}: name it <ticket>.<kind>.md, with a kind from: ${KINDS.join(', ')}`;
  }
  const lines = text.split('\n');
  const isList =
    lines.at(-1) === '' &&
    (lines[0] ?? '').startsWith('- ') &&
    lines.slice(0, -1).every((line) => /^(?:- | {2,})\S/.test(line));
  return isList
    ? null
    : `${file}: must be a list: "- " starts each entry, two spaces each further line, no blank line`;
}

/** The newest ticket first; what has no number comes last. */
function byTicket(a: Entry, b: Entry): number {
  const number = ({ file }: Entry): number => Number(/^\d+/.exec(file)?.[0] ?? -1);
  return number(b) - number(a) || (a.file < b.file ? -1 : 1);
}

/** The entries as the sections of a release. */
export function renderEntries(entries: readonly Entry[]): string {
  const problems = entries.flatMap((entry) => entryProblem(entry) ?? []);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return KINDS.flatMap((kind) => {
    const texts = entries.filter(({ file }) => kindOf(file) === kind).sort(byTicket);
    if (texts.length === 0) return [];
    const title = `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
    return [`### ${title}\n\n${texts.map(({ text }) => text).join('')}`];
  }).join('\n');
}

/** `CHANGELOG.md` with the entries under a heading for `version`, above the earlier releases. */
export function releaseChangelog(
  changelog: string,
  entries: readonly Entry[],
  { version, date }: { version: string; date: string }
): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`"${version}" is not a version (x.y.z)`);
  if (changelog.includes(`\n## [${version}]`)) throw new Error(`${version} is released already`);
  if (entries.length === 0) throw new Error(`${ENTRIES_DIR}/ has no entry to release`);
  if (!changelog.includes(UNRELEASED)) throw new Error('CHANGELOG.md has no Unreleased section');
  const release = `## [${version}] - ${date}\n\n${renderEntries(entries)}`;
  // A function, so that a "$" in an entry stays one.
  return changelog.replace(UNRELEASED, () => `${UNRELEASED}\n${release}`);
}
