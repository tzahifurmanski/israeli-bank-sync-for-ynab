/**
 * Test fixture for `log-file.test.ts`: a configured process that logs ONE line from an `'exit'`
 * listener, the way the demo server reports its network guard, and exits with nothing else
 * queued. Run as `node --import tsx <this> <log dir> <logServer | logServerAtExit>`.
 */
import { configureLogFile, logServer, logServerAtExit } from '../log-file.js';

const [dir, how] = process.argv.slice(2);
if (!dir || (how !== 'logServer' && how !== 'logServerAtExit')) {
  throw new Error('usage: log-at-exit-fixture <log dir> <logServer | logServerAtExit>');
}
configureLogFile({ dir });
process.on('exit', () => {
  if (how === 'logServer') logServer('info', 'reported at exit');
  else logServerAtExit('info', 'reported at exit');
});
process.exit(0);
