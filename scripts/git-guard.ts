/**
 * scripts/git-guard.ts: the entry point `.githooks/pre-push` and `.githooks/commit-msg` call
 * (DECISIONS #113). All logic is in `src/ci/git-guard.ts`.
 *
 *   node --import tsx scripts/git-guard.ts pre-push <remote> <url>   (ref lines on stdin)
 *   node --import tsx scripts/git-guard.ts commit-msg <message file>
 */
import fs from 'node:fs';

import { runCommitMsg, runPrePush, type GuardIo } from '../src/ci/git-guard.js';

const [hook, arg] = process.argv.slice(2);
const io: GuardIo = {
  cwd: process.cwd(),
  env: process.env,
  out: (line) => console.error(line),
  // GIT_GUARD_GITLEAKS is a test knob: the tests point it at a stand-in or at a missing binary.
  gitleaksBin: process.env.GIT_GUARD_GITLEAKS ?? 'gitleaks',
};

if (hook === 'pre-push') {
  process.exit(runPrePush(io, fs.readFileSync(0, 'utf8')));
} else if (hook === 'commit-msg' && arg) {
  process.exit(runCommitMsg(io, arg));
} else {
  console.error('usage: git-guard.ts pre-push | commit-msg <message file>');
  process.exit(2);
}
