import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES } from '../sync/error-codes.js';
import { LOG_EVENTS, type EventInfo } from '../sync/log-events.js';
import type { LogRecord } from '../sync/log-record.js';
import { LOG_MAX_BYTES, LOG_MAX_FILES, REPEAT_LIMIT } from '../sync/log-file.js';
import { LOGS_USAGE } from '../sync/logs-command.js';
import { parseLogRecord, sealRecord } from '../sync/log-record.js';

/**
 * Holds `docs/reference/observability.md` to the code (DECISIONS #170). Whoever investigates a
 * failure reads that document beside the log, so a code it does not list, or an event it
 * describes wrongly, costs them the answer. A failure prints the rows the document must hold.
 */

const DOC = path.join(process.cwd(), 'docs', 'reference', 'observability.md');
const doc = fs.readFileSync(DOC, 'utf8');

/** The lines of the first table under a `## <title>` heading. */
function tableUnder(title: string): string[] {
  const lines = doc.split('\n');
  const start = lines.indexOf(`## ${title}`);
  expect(start).toBeGreaterThan(-1);
  const rest = lines.slice(start + 1);
  const first = rest.findIndex((line) => line.startsWith('|'));
  const end = rest.findIndex((line, i) => i > first && !line.startsWith('|'));
  return rest.slice(first, end === -1 ? undefined : end).filter(Boolean);
}

const row = (...cells: string[]): string => `| ${cells.join(' | ')} |`;
const events: [string, EventInfo][] = Object.entries(LOG_EVENTS);

describe('docs/reference/observability.md', () => {
  it('lists every event the app can write, as the catalogue describes it', () => {
    expect(tableUnder('Events')).toEqual([
      row('Event', 'Level', 'Meaning', 'Attributes'),
      '|---|---|---|---|',
      ...events.map(([name, { level, meaning, attrs }]) =>
        row(
          `\`${name}\``,
          level === 'caller' ? 'any' : level,
          meaning,
          Object.keys(attrs)
            .map((attr) => `\`${attr}\``)
            .join(', ') || 'none'
        )
      ),
    ]);
  });

  it('lists every error code, with its cause and what to check', () => {
    expect(tableUnder('Error codes')).toEqual([
      row('Code', 'Meaning', 'Usual cause', 'Check'),
      '|---|---|---|---|',
      ...Object.entries(ERROR_CODES).map(([code, { meaning, likelyCause, check }]) =>
        row(`\`${code}\``, meaning, likelyCause, check)
      ),
    ]);
  });

  it('shows a record this build would write and read back', () => {
    const example = /```json\n([\s\S]*?)```/.exec(doc)?.[1] ?? '';
    const record = JSON.parse(example) as LogRecord;
    expect(sealRecord(record)).toEqual(record);
    expect(parseLogRecord(JSON.stringify(record))).toEqual(record);
  });

  it('names every logs command, and no other', () => {
    const shown = new Set([...doc.matchAll(/npm run logs -- (\w+)/g)].map((m) => m[1]));
    const real = new Set([...LOGS_USAGE.matchAll(/^ {2}(\w+)/gm)].map((m) => m[1]));
    expect(real.size).toBeGreaterThan(3);
    expect(shown).toEqual(real);
  });

  it('says how much is kept and when repeats are counted', () => {
    expect(doc).toContain(`${LOG_MAX_FILES} files of ${LOG_MAX_BYTES / 1024 / 1024} MB`);
    expect(REPEAT_LIMIT).toBe(5); // "more than five times in a minute"
  });
});
