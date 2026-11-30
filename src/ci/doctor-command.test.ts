import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DOCTOR_USAGE } from '../launcher/doctor.js';

/**
 * `npm run doctor` (DECISIONS #149) as npm runs it: the command line from the root
 * `package.json`, from the repository root, with `node_modules/.bin` on PATH.
 *
 * Only `--help` and an unknown flag are run, so the real script never reaches a check: no port
 * is probed, no Chrome starts and no `op` runs. PATH holds only `node_modules/.bin` and Node's own
 * directory, so even a script that ignored `--help` could not find `op`.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();

function scripts(): Record<string, string> {
  const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  return parsed.scripts ?? {};
}

function runDoctorCommand(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const [command = '', ...rest] = (scripts().doctor ?? '').split(/\s+/);
  const result = spawnSync(command, [...rest, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: [path.join(ROOT, 'node_modules', '.bin'), path.dirname(process.execPath)].join(
        path.delimiter
      ),
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('the npm run doctor command line', () => {
  it('is a one-shot tsx script, like the other one-shot scripts', () => {
    // Its children end with it (Chrome over a pipe, op bounded), so the tsx CLI's signal relay
    // cannot orphan one; the launcher's rule (DECISIONS #83) is for entry points that keep one.
    expect(scripts().doctor).toBe('tsx scripts/doctor.ts');
  });

  it('npm run setup:credentials is the credential setup script, under a name that says so', () => {
    expect(scripts()['setup:credentials']).toBe('tsx scripts/migrate-credentials-to-note.ts');
  });

  it('--help prints the usage and exits 0, before any check', () => {
    const run = runDoctorCommand(['--help']);
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(DOCTOR_USAGE.trim());
    expect(run.status).toBe(0);
  }, 70_000);

  it('an unknown flag is named, with the usage, and exits 1', () => {
    const run = runDoctorCommand(['--fix-everything']);
    expect(run.stderr).toContain('Unknown flag: --fix-everything');
    expect(run.stderr).toContain('Usage: npm run doctor -- [--no-op]');
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  }, 70_000);
});
