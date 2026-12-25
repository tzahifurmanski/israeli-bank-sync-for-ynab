/**
 * logs.ts — read the app's log (data/logs/) and join it with the timing reports and sessions.
 *
 *   npm run logs -- failures | recent | trace <id> | job <id> | session <id> | run [id]  [--json]
 *
 * A thin shell: every command lives in src/sync/logs-command.ts (`runLogsCommand`), tested there.
 * It only reads. The project root is YNAB_SYNC_PROJECT_ROOT or this script's repository.
 */
import path from 'node:path';
import { runLogsCommand } from '../src/sync/logs-command.js';
import { describeError } from '../src/sync/redact.js';

const root = process.env.YNAB_SYNC_PROJECT_ROOT ?? path.resolve(import.meta.dirname, '..');

// `| head` closes the pipe once it has enough, which is no failure.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
  process.exit(0);
});

// The exit code is set, not forced: a pipe (`| head`, an agent) must get everything printed.
runLogsCommand(process.argv.slice(2), { root, print: (line) => console.log(line) }).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(describeError(error));
    process.exitCode = 1;
  }
);
