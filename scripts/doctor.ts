/**
 * scripts/doctor.ts — `npm run doctor`: what a first real sync needs on this machine, checked
 * before the first sync (DECISIONS #149). One line per check (ok, warning or problem, with the
 * fix), then a summary; exit 1 when any check is a problem.
 *
 * A thin shell: the checks and the runner are `src/launcher/doctor*.ts`. It changes nothing,
 * never signs in to a bank or to YNAB, and runs `op` only for the 1Password check, which says so
 * before it runs and is skipped with `--no-op`.
 *
 * Usage: npm run doctor -- [--no-op]
 *
 * A one-shot script, so npm runs it under the `tsx` CLI like the other one-shot scripts. The
 * children it starts end with it: Chrome over a pipe (`WORKER_BROWSER_ARGS`), and `op` bounded.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCTOR_HEADER, DOCTOR_USAGE, parseDoctorArgs, runDoctor } from '../src/launcher/doctor.js';
import { doctorChecks, nodeDoctorDeps } from '../src/launcher/doctor-deps.js';
import { exitWhenFlushed } from '../src/sync/worker-lifecycle.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function main(): Promise<number> {
  const parsed = parseDoctorArgs(process.argv.slice(2));
  if (parsed.kind === 'help') {
    console.log(DOCTOR_USAGE);
    return 0;
  }
  if (parsed.kind === 'error') {
    console.error(`Unknown flag: ${parsed.flag}\n`);
    console.error(DOCTOR_USAGE);
    return 1;
  }
  console.log(DOCTOR_HEADER);
  const checks = doctorChecks(nodeDoctorDeps(ROOT_DIR), { skipOp: parsed.skipOp });
  const report = await runDoctor(checks, (line) => console.log(line));
  return report.exitCode;
}

/** Exit once everything written has reached the terminal or the pipe (the worker's own rule). */
function exitWhenWritten(code: number): void {
  exitWhenFlushed(code, {
    streams: [process.stdout, process.stderr],
    exit: (exitCode) => process.exit(exitCode),
  });
}

main().then(exitWhenWritten, (error: unknown) => {
  console.error(`[doctor] stopped: ${error instanceof Error ? error.name : 'a thrown value'}`);
  exitWhenWritten(1);
});
