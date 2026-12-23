/**
 * Test fixture for `log-file.test.ts`: a process that queues 200 log lines and exits at once,
 * so the test can see what the exit hook writes. Run as `node --import tsx <this> <log dir>`.
 */
import { configureLogFile, logEvent } from '../log-file.js';

const dir = process.argv[2];
if (!dir) throw new Error('usage: log-exit-fixture <log dir>');
configureLogFile({ dir });
for (let i = 1; i <= 200; i++) logEvent('server.stopped', { msg: `exit line ${i}` });
process.exit(0);
