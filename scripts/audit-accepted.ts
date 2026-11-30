/**
 * scripts/audit-accepted.ts: a maintainer's hand check of `npm audit` against the advisories
 * accepted in DECISIONS #120. NOT a CI step and not a hook: CI must not go red because an
 * advisory was published. Run it on every scraper bump and every Dependabot security PR:
 *
 *   npx tsx scripts/audit-accepted.ts
 *
 * It prints (a) accepted and still present, (b) accepted but gone (remove from the list), and
 * (c) NEW high or critical advisories that are not accepted (exit code 1). The logic is in
 * `src/ci/audit-accepted.ts`. It needs the npm registry, nothing else: `npm audit` posts the
 * dependency names and versions of package-lock.json, and no other repository data.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  compareAudit,
  parseAcceptedList,
  parseAuditAdvisories,
  renderComparison,
} from '../src/ci/audit-accepted.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const accepted = parseAcceptedList(
  JSON.parse(readFileSync(path.join(ROOT, 'docs/decisions/0120-accepted-advisories.json'), 'utf8'))
);

// `npm audit` exits non-zero whenever it finds anything, so its exit status says nothing here:
// what matters is that it printed JSON.
const run = spawnSync('npm', ['audit', '--json'], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (run.error !== undefined) throw run.error;
let audit: unknown;
try {
  audit = JSON.parse(run.stdout);
} catch {
  console.error('npm audit printed no JSON (offline or registry error); nothing was compared.');
  process.exit(2);
}

const { lines, exitCode } = renderComparison(compareAudit(accepted, parseAuditAdvisories(audit)));
for (const line of lines) console.log(line);
process.exit(exitCode);
