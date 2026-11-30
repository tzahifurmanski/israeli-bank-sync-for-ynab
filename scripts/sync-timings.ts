/**
 * sync-timings.ts — read the sync worker's timing reports (data/sync-timings/).
 *
 *   npx tsx scripts/sync-timings.ts list
 *   npx tsx scripts/sync-timings.ts show [run|latest]
 *   npx tsx scripts/sync-timings.ts baseline <run> [<run> …]
 *   npx tsx scripts/sync-timings.ts compare [baseline] [run]
 *
 * A thin shell: every command lives in src/sync/sync-timings-io.ts (`runTimingsCommand`),
 * tested there. The folder is <project root>/data/sync-timings (`TIMINGS_DIR`, the same one the
 * server names for the worker), the project root being YNAB_SYNC_PROJECT_ROOT or this script's
 * repository.
 */
import path from 'node:path';
import { runTimingsCommand } from '../src/sync/sync-timings-io.js';
import { TIMINGS_DIR } from '../src/sync/sync-timings.js';
import { describeError } from '../src/sync/redact.js';

const root = process.env.YNAB_SYNC_PROJECT_ROOT ?? path.resolve(import.meta.dirname, '..');
const dir = path.join(root, ...TIMINGS_DIR);

runTimingsCommand(process.argv.slice(2), { dir, print: (line) => console.log(line) })
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(describeError(err));
    process.exit(1);
  });
