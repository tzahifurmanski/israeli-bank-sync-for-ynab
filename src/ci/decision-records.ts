import fs from 'node:fs';
import path from 'node:path';

/**
 * The decision records under `docs/decisions/`, read from disk: what `docs-guards.test.ts` holds
 * the documents to, and what `npm run decisions` prints as an index.
 *
 * The first records are numbered 1 to {@link LAST_NUMBER}. That needed one counter, and pull
 * requests that were open together all took the next number, so each merge put the others in
 * conflict. A record is now named after its ticket, which nobody else has (DECISIONS #gh-122).
 */

export const DECISIONS_DIR = 'docs/decisions';

/** The last decision that was given a number. A later one has the id `gh-<ticket>`. */
export const LAST_NUMBER = 181;

/** An id as it is written after a `#`: `40`, `gh-82`, or `gh-82b` for a ticket's second record. */
export const ID = '(?:gh-\\d+[a-z]?|\\d+)';

/**
 * The areas a decision can belong to, in the order their sections appear in the index (the
 * index is rendered in this order). A new area is a new entry here; its `###` section then
 * appears in the index by itself.
 */
export const AREAS = [
  'Product and architecture',
  'Sync and matching',
  'Import and YNAB',
  'Credentials and security',
  'Web app and review',
  'Worker and jobs',
  'Providers and patches',
  'CI and process',
  'Documentation',
];

/** The only keys a decision header may carry. A typo such as `Since Then` fails here. */
const HEADER_KEYS = new Set([
  'Status',
  'Date',
  'Area',
  'Original title',
  'Supersedes',
  'Amends',
  'Recorded',
  'Since then',
]);

/** Files in `docs/decisions/` that are not decision records. The template's worked example
 *  links to a file that does not exist, by design, so it is also left out of the link check. */
export const NON_DECISION_FILES = new Set(['TEMPLATE.md']);

export interface Decision {
  file: string;
  id: string;
  title: string;
  status: string;
  date: string;
  area: string;
  supersedes: string;
  amends: string;
  sinceThen: string;
}

/** What a decision's file name starts with: `0040-` or `gh-82-`. */
export function filePrefix(id: string): string {
  return `${id.padStart(/^\d/.test(id) ? 4 : 0, '0')}-`;
}

/**
 * Parses one decision file's header: the `# <id>. Title` line, a blank line, then a contiguous
 * block of `- **Key:** value` lines. Throws a readable error naming the file, so a malformed
 * header fails the test that asked for it and not the whole suite at load time.
 */
export function parseDecision(file: string, text: string): Decision {
  const lines = text.split('\n');
  const heading = new RegExp(`^# (${ID})\\. (.+)$`).exec(lines[0] ?? '');
  if (!heading?.[1] || !heading[2] || lines[1] !== '') {
    throw new Error(`${file}: must start with "# gh-<ticket>. Title" and a blank line`);
  }
  const fields = new Map<string, string>();
  for (const line of lines.slice(2)) {
    if (line === '') break;
    const field = /^- \*\*([^*]+):\*\* (.+)$/.exec(line);
    const key = field?.[1];
    if (!key || !field[2] || !HEADER_KEYS.has(key) || fields.has(key)) {
      throw new Error(
        `${file}: bad header line "${line.slice(0, 60)}". Each line is "- **Key:** value", ` +
          `once per key, with a key from: ${[...HEADER_KEYS].join(', ')}`
      );
    }
    fields.set(key, field[2].trim());
  }
  const required = (key: string): string => {
    const value = fields.get(key);
    if (value === undefined) throw new Error(`${file}: header has no "- **${key}:**" line`);
    return value;
  };
  return {
    file,
    id: heading[1],
    title: heading[2].trim(),
    status: required('Status'),
    date: required('Date'),
    area: required('Area'),
    supersedes: fields.get('Supersedes') ?? '',
    amends: fields.get('Amends') ?? '',
    sinceThen: fields.get('Since then') ?? '',
  };
}

/** Every decision under `root`, in file-name order. */
export function readDecisions(root: string): Decision[] {
  const dir = path.join(root, DECISIONS_DIR);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.md') && !NON_DECISION_FILES.has(name))
    .sort()
    .map((name) => parseDecision(name, fs.readFileSync(path.join(dir, name), 'utf8')));
}

/** What is wrong with the ids of the records, one line each. */
export function idProblems(decisions: readonly Pick<Decision, 'file' | 'id'>[]): string[] {
  const seen = new Set<string>();
  const problems = decisions.flatMap(({ file, id }) => {
    const isRepeated = seen.has(id);
    seen.add(id);
    if (/^\d/.test(id) && Number(id) > LAST_NUMBER) {
      return [
        `${file}: decisions are not numbered any more. Name it gh-<ticket>-<title>.md, with the ` +
          'number of its issue, and start it with "# gh-<ticket>. <title>"',
      ];
    }
    if (isRepeated) {
      return [`${file}: there is another decision ${id}. A record that is new is gh-<ticket>`];
    }
    return file.startsWith(filePrefix(id)) ? [] : [`${file}: says it is decision ${id}`];
  });
  const missing = Array.from({ length: LAST_NUMBER }, (_, index) => String(index + 1)).filter(
    (id) => !seen.has(id)
  );
  return [...problems, ...missing.map((id) => `decision ${id} is gone: a record is never deleted`)];
}

/** The numbered ones first, then by ticket. */
function byId(a: Decision, b: Decision): number {
  const isNumbered = ({ id }: Decision): number => (/^\d/.test(id) ? 0 : 1);
  return isNumbered(a) - isNumbered(b) || a.id.localeCompare(b.id, 'en', { numeric: true });
}

/**
 * The index of the records: one section per area in `AREAS` order. It is printed and not kept in
 * a file, because every new record would add a row to it. Links are relative to `docs/`.
 */
export function renderIndex(decisions: readonly Decision[]): string {
  const sections = AREAS.flatMap((area) => {
    const rows = decisions
      .filter((decision) => decision.area === area)
      .sort(byId)
      .map(
        (d) =>
          `| [${d.id}](decisions/${d.file}) | ${d.title} | ${d.date} | ` +
          `${d.status.replaceAll('](', '](decisions/')} |`
      );
    if (rows.length === 0) return [];
    return [[`### ${area}`, '', '| # | Decision | Date | Status |', '|---|---|---|---|', ...rows]];
  });
  return `${sections.map((section) => section.join('\n')).join('\n\n')}\n`;
}
