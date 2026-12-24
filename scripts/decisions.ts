/**
 * scripts/decisions.ts: `npm run decisions`. Prints the index of the decision records, grouped by
 * area, with the status of each, from their headers (logic in `src/ci/decision-records.ts`).
 */
import path from 'node:path';

import { readDecisions, renderIndex } from '../src/ci/decision-records.js';

process.stdout.write(renderIndex(readDecisions(path.resolve(import.meta.dirname, '..'))));
