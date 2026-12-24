/**
 * `npm run doctor` (`scripts/doctor.ts`, DECISIONS #149): what a first real sync needs on this
 * machine, checked before the first sync instead of discovered during it. This module is the
 * runner: the checks are a list of `DoctorCheck`s (`./doctor-deps.ts` builds the real list), each
 * returns ok, warning or problem with the fix in plain words, and the runner prints one line per
 * check, then a summary. The exit code is 1 when any check is a problem.
 *
 * Nothing here prints: every line goes through the caller's `out`, and the script writes them.
 * A check that throws is a problem that names only the error's type, never its text, so no check
 * can leak what a tool printed into the terminal by failing.
 */

export type CheckStatus = 'ok' | 'warning' | 'problem';

export interface CheckResult {
  status: CheckStatus;
  /** What was found, as one or more sentences. Never a credential, a note's content or a config value. */
  detail: string;
  /** What to do, in plain words; absent when nothing needs doing. */
  fix?: string | undefined;
  /**
   * Set when the check did not run: why, in a few words (`--no-op`, demo mode). The summary names
   * every skipped check and then never says that nothing stops a real sync.
   */
  skipped?: string | undefined;
}

export interface DoctorCheck {
  /** What is checked: a tool, a file or a port, as the line names it. */
  name: string;
  /** Printed before the check runs: what it is about to do that a person may notice (a prompt). */
  notice?: string | (() => Promise<string | undefined>) | undefined;
  run(): CheckResult | Promise<CheckResult>;
}

export type NamedResult = CheckResult & { name: string };

export interface DoctorReport {
  results: NamedResult[];
  exitCode: 0 | 1;
}

export type DoctorArgs =
  { kind: 'run'; skipOp: boolean } | { kind: 'help' } | { kind: 'error'; flag: string };

export const DOCTOR_USAGE = `Usage: npm run doctor -- [--no-op]

Checks what a real sync needs on this machine and prints one line per check: ok, warning or
problem, with what to do. It changes nothing and never signs in to a bank or to YNAB.
A warning still exits 0; only a problem exits 1.

The 1Password check lists the item titles in each vault your logins are in and runs op item get
on each login item (the CLI returns item JSON; the doctor keeps only field IDs and labels, and
discards values without printing or logging them), so 1Password may ask you to approve access.
The demo (npm run demo) needs none of this.

  --no-op   Skip the 1Password check: no op command runs.
  --help    Show this help text and exit.
`;

/** The first line the script prints. */
export const DOCTOR_HEADER =
  'Checking what a real sync needs on this machine. Nothing is changed, and no bank or YNAB is contacted.';

/** `--help` wins over everything; `--no-op` is the only other flag. */
export function parseDoctorArgs(argv: readonly string[]): DoctorArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' };
  let skipOp = false;
  for (const arg of argv) {
    if (arg === '--no-op') {
      skipOp = true;
      continue;
    }
    return { kind: 'error', flag: arg };
  }
  return { kind: 'run', skipOp };
}

const LABELS: Record<CheckStatus, string> = {
  ok: 'ok     ',
  warning: 'warning',
  problem: 'problem',
};

const NOTICE_LABEL = 'note   ';

/** A sentence ends with one full stop, whether or not the text brought its own. */
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export function formatCheckMessage(name: string, result: CheckResult): string {
  const fix = result.fix === undefined ? '' : ` Fix: ${sentence(result.fix)}`;
  return `${name}: ${result.detail}${fix}`;
}

/** `<status>  <name>: <detail> Fix: <fix>.` — one line per check. */
export function formatCheckLine(name: string, result: CheckResult): string {
  return `${LABELS[result.status]}  ${formatCheckMessage(name, result)}`;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "a", "a and b", "a, b and c". */
const andList = (items: readonly string[]): string =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * The tally, and what it means. It says that nothing stops a real sync only when every check
 * ran: with one skipped, it names what was not checked instead.
 */
export function summaryLine(results: readonly NamedResult[]): string {
  const count = (status: CheckStatus): number => results.filter((r) => r.status === status).length;
  const problems = count('problem');
  const tally = `${plural(problems, 'problem')}, ${plural(count('warning'), 'warning')}, ${count('ok')} ok.`;
  const skipped = results.flatMap((r) =>
    r.skipped === undefined ? [] : [`${r.name} (${r.skipped})`]
  );
  const notChecked = skipped.length === 0 ? '' : `Not checked: ${andList(skipped)}`;
  if (problems > 0) {
    const named = notChecked === '' ? '' : `${notChecked}. `;
    return `${tally} ${named}Fix each problem above, then run npm run doctor again.`;
  }
  const verdict =
    notChecked === ''
      ? 'Nothing above stops a real sync.'
      : `${notChecked}, so this does not show that a real sync can run.`;
  return `${tally} ${verdict} The doctor does not sign in to a bank or to YNAB.`;
}

/** The type of what a check threw: an error's name, never its message. */
function thrownType(error: unknown): string {
  return error instanceof Error ? error.name : 'a thrown value';
}

/** Run every check in order, printing its notice before it and its line after it. */
export async function runDoctor(
  checks: readonly DoctorCheck[],
  out: (line: string) => void
): Promise<DoctorReport> {
  const results: NamedResult[] = [];
  for (const check of checks) {
    let result: CheckResult;
    try {
      const notice = typeof check.notice === 'function' ? await check.notice() : check.notice;
      if (notice !== undefined) out(`${NOTICE_LABEL}  ${check.name}: ${notice}`);
      result = await check.run();
    } catch (error) {
      result = {
        status: 'problem',
        detail: `the check could not finish (${thrownType(error)}).`,
        fix: 'run npm run doctor again, and report it if it happens again',
      };
    }
    results.push({ name: check.name, ...result });
    out(formatCheckLine(check.name, result));
  }
  out('');
  out(summaryLine(results));
  return { results, exitCode: results.some((r) => r.status === 'problem') ? 1 : 0 };
}
