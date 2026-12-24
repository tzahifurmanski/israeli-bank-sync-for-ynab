import fs from 'node:fs';
import path from 'node:path';

/**
 * The decision records under `docs/decisions/`, read from disk: what `docs-guards.test.ts` holds
 * the documents to, and what `npm run decisions` prints as an index.
 */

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
  number: number;
  title: string;
  status: string;
  date: string;
  area: string;
  supersedes: string;
  amends: string;
  sinceThen: string;
}

/**
 * Parses one decision file's header: the `# N. Title` line, a blank line, then a contiguous
 * block of `- **Key:** value` lines. Throws a readable error naming the file, so a malformed
 * header fails the test that asked for it and not the whole suite at load time.
 */
function parseDecision(file: string, text: string): Decision {
  const lines = text.split('\n');
  const heading = /^# (\d+)\. (.+)$/.exec(lines[0] ?? '');
  if (!heading?.[1] || !heading[2] || lines[1] !== '') {
    throw new Error(`${file}: must start with "# N. Title" and a blank line`);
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
    number: Number(heading[1]),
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
  const dir = path.join(root, 'docs', 'decisions');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.md') && !NON_DECISION_FILES.has(name))
    .sort()
    .map((name) => parseDecision(name, fs.readFileSync(path.join(dir, name), 'utf8')));
}

/**
 * The index of the records: one section per area in `AREAS` order, rows in number order. It is
 * printed and not kept in a file. Links are relative to `docs/`.
 */
export function renderIndex(decisions: Decision[]): string {
  const sections = AREAS.flatMap((area) => {
    const rows = decisions
      .filter((decision) => decision.area === area)
      .sort((a, b) => a.number - b.number)
      .map(
        (d) =>
          `| [${d.number}](decisions/${d.file}) | ${d.title} | ${d.date} | ` +
          `${d.status.replaceAll('](', '](decisions/')} |`
      );
    if (rows.length === 0) return [];
    return [[`### ${area}`, '', '| # | Decision | Date | Status |', '|---|---|---|---|', ...rows]];
  });
  return `${sections.map((section) => section.join('\n')).join('\n\n')}\n`;
}
