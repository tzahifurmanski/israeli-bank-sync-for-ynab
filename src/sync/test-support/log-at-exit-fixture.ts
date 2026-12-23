/**
 * Test fixture for `log-file.test.ts`: a configured process that logs ONE line from an `'exit'`
 * listener, the way the demo server reports its network guard, and exits with nothing else
 * queued. Run as `node --import tsx <this> <log dir> <logEvent | logEventAtExit>`.
 */
import { configureLogFile, logEvent, logEventAtExit } from '../log-file.js';

const [dir, how] = process.argv.slice(2);
if (!dir || (how !== 'logEvent' && how !== 'logEventAtExit')) {
  throw new Error('usage: log-at-exit-fixture <log dir> <logEvent | logEventAtExit>');
}
configureLogFile({ dir });
process.on('exit', () => {
  if (how === 'logEvent') logEvent('server.stopped', { msg: 'reported at exit' });
  else logEventAtExit('server.stopped', { msg: 'reported at exit' });
});
process.exit(0);
