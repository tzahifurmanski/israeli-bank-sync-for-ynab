import { describe, expect, it } from '@jest/globals';
import {
  DOCTOR_USAGE,
  formatCheckLine,
  parseDoctorArgs,
  runDoctor,
  summaryLine,
  type DoctorCheck,
} from './doctor.js';

function recorder(): { lines: string[]; out: (line: string) => void } {
  const lines: string[] = [];
  return { lines, out: (line) => lines.push(line) };
}

const ok = (name: string, detail = 'fine.'): DoctorCheck => ({
  name,
  run: () => ({ status: 'ok', detail }),
});

describe('parseDoctorArgs', () => {
  it('runs every check by default', () => {
    expect(parseDoctorArgs([])).toEqual({ kind: 'run', skipOp: false });
  });

  it('--no-op skips the 1Password check', () => {
    expect(parseDoctorArgs(['--no-op'])).toEqual({ kind: 'run', skipOp: true });
  });

  it('--help and -h win over everything else', () => {
    expect(parseDoctorArgs(['--no-op', '--help'])).toEqual({ kind: 'help' });
    expect(parseDoctorArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it('names the first flag it does not know', () => {
    expect(parseDoctorArgs(['--no-op', '--fix', '--x'])).toEqual({ kind: 'error', flag: '--fix' });
  });

  it('the usage names the command, the one flag and the 1Password prompt', () => {
    expect(DOCTOR_USAGE).toMatch(/^Usage: npm run doctor -- \[--no-op\]/);
    expect(DOCTOR_USAGE).toContain('--no-op');
    expect(DOCTOR_USAGE).toContain('1Password may ask you to approve access');
  });

  it('the usage says what each status does to the exit code', () => {
    expect(DOCTOR_USAGE).toContain('A warning still exits 0; only a problem exits 1.');
  });
});

describe('formatCheckLine', () => {
  it('puts the status first, then the check, what was found and what to do', () => {
    expect(
      formatCheckLine('Chrome', { status: 'problem', detail: 'not installed.', fix: 'run x' })
    ).toBe('problem  Chrome: not installed. Fix: run x.');
    expect(formatCheckLine('Node.js', { status: 'ok', detail: 'Node 26.' })).toBe(
      'ok       Node.js: Node 26.'
    );
    expect(formatCheckLine('Port', { status: 'warning', detail: 'slow.', fix: 'wait.' })).toBe(
      'warning  Port: slow. Fix: wait.'
    );
  });
});

describe('summaryLine', () => {
  it('counts each status and says what to do when something is a problem', () => {
    expect(
      summaryLine([
        { name: 'a', status: 'problem', detail: '' },
        { name: 'b', status: 'problem', detail: '' },
        { name: 'c', status: 'warning', detail: '' },
        { name: 'd', status: 'ok', detail: '' },
      ])
    ).toBe('2 problems, 1 warning, 1 ok. Fix each problem above, then run npm run doctor again.');
  });

  it('says nothing found stops a sync, and what it did not check, when nothing is a problem', () => {
    expect(summaryLine([{ name: 'a', status: 'ok', detail: '' }])).toBe(
      '0 problems, 0 warnings, 1 ok. Nothing above stops a real sync. The doctor does not sign ' +
        'in to a bank or to YNAB.'
    );
  });

  it('never says nothing stops a sync when a check was skipped: it names what was not checked', () => {
    const line = summaryLine([
      { name: 'Node.js', status: 'ok', detail: '' },
      { name: '1Password', status: 'warning', detail: '', skipped: '--no-op' },
    ]);
    expect(line).toBe(
      '0 problems, 1 warning, 1 ok. Not checked: 1Password (--no-op), so this does not show that ' +
        'a real sync can run. The doctor does not sign in to a bank or to YNAB.'
    );
    expect(line).not.toContain('Nothing above stops a real sync');
  });

  it('names every skipped check, beside the problems too', () => {
    expect(
      summaryLine([
        { name: 'config/accounts.json', status: 'problem', detail: '' },
        {
          name: 'OneZero certificate',
          status: 'warning',
          detail: '',
          skipped: 'config/accounts.json cannot be used',
        },
        { name: '1Password', status: 'warning', detail: '', skipped: '--no-op' },
      ])
    ).toBe(
      '1 problem, 2 warnings, 0 ok. Not checked: OneZero certificate (config/accounts.json cannot ' +
        'be used) and 1Password (--no-op). Fix each problem above, then run npm run doctor again.'
    );
  });
});

describe('runDoctor', () => {
  it('prints one line per check in order, then the summary, and exits 0 without a problem', async () => {
    const { lines, out } = recorder();
    const report = await runDoctor(
      [
        ok('First', 'one.'),
        { name: 'Second', run: () => ({ status: 'warning', detail: 'two.', fix: 'look' }) },
      ],
      out
    );
    expect(lines).toEqual([
      'ok       First: one.',
      'warning  Second: two. Fix: look.',
      '',
      '0 problems, 1 warning, 1 ok. Nothing above stops a real sync. The doctor does not sign in ' +
        'to a bank or to YNAB.',
    ]);
    expect(report.exitCode).toBe(0);
    expect(report.results.map((r) => r.status)).toEqual(['ok', 'warning']);
  });

  it('exits 1 when any check is a problem', async () => {
    const { out } = recorder();
    const report = await runDoctor(
      [ok('A'), { name: 'B', run: async () => ({ status: 'problem', detail: 'no.' }) }, ok('C')],
      out
    );
    expect(report.exitCode).toBe(1);
  });

  it("prints a check's notice before the check runs, never after", async () => {
    const order: string[] = [];
    const report = await runDoctor(
      [
        {
          name: '1Password',
          notice: 'about to ask.',
          run: () => {
            order.push('ran');
            return { status: 'ok', detail: 'yes.' };
          },
        },
      ],
      (line) => order.push(line)
    );
    expect(order.slice(0, 3)).toEqual([
      'note     1Password: about to ask.',
      'ran',
      'ok       1Password: yes.',
    ]);
    expect(report.exitCode).toBe(0);
  });

  it('a check that throws is a problem naming only the error type, never its text', async () => {
    const { lines, out } = recorder();
    const report = await runDoctor(
      [
        {
          name: 'Broken',
          run: () => {
            throw new TypeError('ibs-doctor-secret-looking-text');
          },
        },
        ok('After'),
      ],
      out
    );
    expect(report.exitCode).toBe(1);
    expect(lines[0]).toBe(
      'problem  Broken: the check could not finish (TypeError). Fix: run npm run doctor again, ' +
        'and report it if it happens again.'
    );
    expect(lines[1]).toBe('ok       After: fine.');
    expect(lines.join('\n')).not.toContain('ibs-doctor-secret-looking-text');
  });

  it('a thrown non-error is named as such, and its text is not shown', async () => {
    const { lines, out } = recorder();
    const plain: unknown = 'ibs-doctor-plain-thrown-text';
    await runDoctor(
      [
        {
          name: 'Odd',
          run: () => {
            throw plain;
          },
        },
      ],
      out
    );
    expect(lines[0]).toContain('the check could not finish (a thrown value)');
    expect(lines.join('\n')).not.toContain('ibs-doctor-plain-thrown-text');
  });
});
