/**
 * scripts/changelog.ts: `npm run changelog`. Prints what changed since the last release, collected
 * from `changelog.d/` (DECISIONS #gh-122).
 *
 *   npm run changelog -- --release 1.1.0
 *
 * moves those entries into `CHANGELOG.md` under a heading with that version and today's date, and
 * deletes their files. It touches nothing else: the version in the manifests changes with it
 * (`src/ci/release-version.test.ts`). The logic is in `src/ci/changelog-entries.ts`.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  ENTRIES_DIR,
  ENTRIES_README,
  releaseChangelog,
  renderEntries,
} from '../src/ci/changelog-entries.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
const { values } = parseArgs({ options: { release: { type: 'string' } } });

const entries = readdirSync(path.join(ROOT, ENTRIES_DIR))
  .filter((file) => file !== ENTRIES_README)
  .map((file) => ({ file, text: readFileSync(path.join(ROOT, ENTRIES_DIR, file), 'utf8') }));

if (values.release === undefined) {
  console.log(renderEntries(entries));
} else {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
  const changelog = readFileSync(CHANGELOG, 'utf8');
  writeFileSync(CHANGELOG, releaseChangelog(changelog, entries, { version: values.release, date }));
  for (const { file } of entries) rmSync(path.join(ROOT, ENTRIES_DIR, file));
  console.log(`CHANGELOG.md has ${values.release}, with ${entries.length} files of entries.`);
}
