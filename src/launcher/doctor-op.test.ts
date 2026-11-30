import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEMO_OP_REFUSED,
  OpTimeoutError,
  __opExecWithTimeoutForTests,
  defaultExec,
  type OpExec,
} from '../credentials/op-exec.js';
import { runDoctor } from './doctor.js';
import { onePasswordCheck, type OnePasswordDeps } from './doctor-op.js';

const LOCATION = { vault: 'YNAB-Automation', item: 'YNAB-Sync-Credentials' };

/** What a stub prints that the doctor must never repeat: a value-looking line and item metadata. */
const STUB_SECRET = 'ibs-doctor-stub-concealed-value';
const STUB_TITLE = 'ibs-doctor-other-item-title';

function deps(overrides: Partial<OnePasswordDeps> = {}): OnePasswordDeps {
  return {
    skip: false,
    demo: false,
    exec: () => '[]',
    location: LOCATION,
    ...overrides,
  };
}

/** A fake runner that answers `op item list` with these titles, and records each call. */
function listing(titles: string[]): { exec: OpExec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: OpExec = (_cmd, args) => {
    calls.push(args);
    return JSON.stringify(
      titles.map((title, i) => ({
        id: `id${i}`,
        title,
        updated_at: '2026-11-01T00:00:00Z',
        additional_information: STUB_SECRET,
      }))
    );
  };
  return { exec, calls };
}

/** A runner whose call fails the way `execFileSync` does: op's stderr in the message. */
function failing(error: unknown): OpExec {
  return () => {
    throw error;
  };
}

const execError = (stderr: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(`Command failed: op item list\n${stderr}`), {
    status: 1,
    stdout: STUB_SECRET,
    stderr,
    ...extra,
  });

async function run(d: OnePasswordDeps): Promise<{ lines: string[]; status: string; text: string }> {
  const lines: string[] = [];
  const report = await runDoctor([onePasswordCheck(d)], (line) => lines.push(line));
  return { lines, status: report.results[0]?.status ?? '', text: lines.join('\n') };
}

describe('the 1Password check', () => {
  it('lists the vault with one call that reads titles only, never an item', async () => {
    const { exec, calls } = listing([LOCATION.item, STUB_TITLE]);
    const { lines, status } = await run(deps({ exec }));
    expect(calls).toEqual([['item', 'list', '--vault', 'YNAB-Automation', '--format', 'json']]);
    expect(status).toBe('ok');
    expect(lines[1]).toBe(
      'ok       1Password: the 1Password CLI is signed in, and the credentials note ' +
        '"YNAB-Sync-Credentials" is in vault "YNAB-Automation".'
    );
  });

  it('says before it runs that 1Password may ask, and how to skip it', async () => {
    const { lines } = await run(deps({ exec: listing([LOCATION.item]).exec }));
    expect(lines[0]).toBe(
      'note     1Password: next, op item list --vault "YNAB-Automation" (item titles only, never ' +
        "an item's content). 1Password may ask you to approve access. To skip this check: " +
        'npm run doctor -- --no-op'
    );
  });

  it('never repeats anything op printed: not another title, not item metadata', async () => {
    const { text } = await run(deps({ exec: listing([STUB_TITLE]).exec }));
    expect(text).not.toContain(STUB_TITLE);
    expect(text).not.toContain(STUB_SECRET);
  });

  it('no note is a problem: set up the credentials first', async () => {
    const { lines, status } = await run(deps({ exec: listing([STUB_TITLE]).exec }));
    expect(status).toBe('problem');
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI is signed in, but vault "YNAB-Automation" has no item ' +
        'named "YNAB-Sync-Credentials". Fix: create the per-provider items and the ynab_api_token ' +
        'item, then run npm run setup:credentials (README, "Set up", step 3).'
    );
  });

  it('only an interrupted save left there: rename it back', async () => {
    const { lines, status } = await run(
      deps({ exec: listing([`${LOCATION.item}-previous`]).exec })
    );
    expect(status).toBe('problem');
    expect(lines[1]).toContain(
      'no item is named "YNAB-Sync-Credentials", but "YNAB-Sync-Credentials-previous" is in vault ' +
        '"YNAB-Automation": an earlier save was interrupted.'
    );
    expect(lines[1]).toContain(
      'Fix: rename "YNAB-Sync-Credentials-previous" to "YNAB-Sync-Credentials" in 1Password.'
    );
  });

  it('two notes with the real title: a problem, because the app refuses to save', async () => {
    const { lines, status } = await run(
      deps({ exec: listing([LOCATION.item, LOCATION.item]).exec })
    );
    expect(status).toBe('problem');
    expect(lines[1]).toContain(
      '2 items in vault "YNAB-Automation" are named "YNAB-Sync-Credentials"'
    );
    expect(lines[1]).toContain('Fix: keep the newer one and delete the other in 1Password');
  });

  it('a -new copy beside the note: a warning, because a save would be refused', async () => {
    const { lines, status } = await run(
      deps({ exec: listing([LOCATION.item, `${LOCATION.item}-new`]).exec })
    );
    expect(status).toBe('warning');
    expect(lines[1]).toContain('"YNAB-Sync-Credentials-new" is beside it');
  });

  it('--no-op: a warning, and no op command runs', async () => {
    let called = false;
    const { lines, status } = await run(
      deps({
        skip: true,
        exec: () => {
          called = true;
          return '[]';
        },
      })
    );
    expect(called).toBe(false);
    expect(status).toBe('warning');
    expect(lines).toHaveLength(3); // no notice: nothing is about to ask
    expect(lines[0]).toBe(
      'warning  1Password: not checked (--no-op). A real sync needs the 1Password CLI signed in ' +
        'and the credentials note in place. Fix: run npm run doctor without --no-op.'
    );
    // The summary says what was skipped, never that nothing stops a real sync.
    expect(lines[2]).toContain('Not checked: 1Password (--no-op)');
    expect(lines[2]).not.toContain('Nothing above stops a real sync');
  });

  it('demo mode: refused before any runner is called, and no notice', async () => {
    let called = false;
    const { lines, status } = await run(
      deps({
        demo: true,
        exec: () => {
          called = true;
          return '[]';
        },
      })
    );
    expect(called).toBe(false);
    expect(status).toBe('problem');
    expect(lines[0]).toBe(
      'problem  1Password: not checked: YNAB_SYNC_DEMO=1 is set, and demo mode never runs ' +
        '1Password (op). Fix: only npm run demo sets YNAB_SYNC_DEMO; unset it, then run npm run ' +
        'doctor again.'
    );
    expect(lines[2]).toContain('Not checked: 1Password (demo mode)');
  });

  it("the runner's own demo refusal reads the same", async () => {
    const { lines } = await run(deps({ exec: failing(new Error(DEMO_OP_REFUSED)) }));
    expect(lines[1]).toContain('not checked: YNAB_SYNC_DEMO=1 is set');
    expect(lines[3]).toContain('Not checked: 1Password (demo mode)');
  });

  it('op missing from PATH is a problem with where to get it', async () => {
    const enoent = Object.assign(new Error('spawnSync op ENOENT'), { code: 'ENOENT' });
    const { lines } = await run(deps({ exec: failing(enoent) }));
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI (op) is not installed, or not on PATH. Fix: install ' +
        'it (https://developer.1password.com/docs/cli/get-started/), turn on the 1Password ' +
        "app's CLI integration (Settings, Developer), then run npm run doctor again."
    );
  });

  it.each([
    ['not signed in', '[ERROR] 2026/11/29 You are not currently signed in.'],
    ['no account', '[ERROR] 2026/11/29 No accounts configured for use with 1Password CLI.'],
    ['account not signed in', '[ERROR] 2026/11/29 account is not signed in'],
  ])('%s: a problem saying to sign in, never what op said', async (_name, stderr) => {
    const { lines, text } = await run(deps({ exec: failing(execError(stderr)) }));
    expect(lines[1]).toBe(
      "problem  1Password: the 1Password CLI is not signed in. Fix: turn on the 1Password app's " +
        'CLI integration (Settings, Developer), or run op signin, then run npm run doctor again.'
    );
    expect(text).not.toContain(stderr);
    expect(text).not.toContain(STUB_SECRET);
  });

  it('a vault that does not exist names the variable that picks it', async () => {
    const { lines } = await run(
      deps({
        exec: failing(execError('[ERROR] "YNAB-Automation" isn\'t a vault in this account.')),
      })
    );
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI found no vault named "YNAB-Automation". Fix: create ' +
        'it, or set YNAB_SYNC_OP_VAULT to the vault that holds the credentials note.'
    );
  });

  it('a dismissed prompt says to approve it', async () => {
    const { lines } = await run(
      deps({ exec: failing(execError('[ERROR] authorization prompt dismissed, please try again')) })
    );
    expect(lines[1]).toBe(
      'problem  1Password: 1Password did not approve access. Fix: run npm run doctor again and ' +
        'approve the 1Password prompt.'
    );
  });

  it('any other op failure is a problem that repeats none of its text', async () => {
    const stderr = `[ERROR] something unexpected about ${STUB_TITLE}`;
    const { lines, text } = await run(deps({ exec: failing(execError(stderr)) }));
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI could not list vault "YNAB-Automation" (its message ' +
        'is not shown: it can name items). Fix: unlock 1Password, check that its CLI integration ' +
        'is on (or run op signin) and that the vault exists, then run npm run doctor again.'
    );
    expect(text).not.toContain(STUB_TITLE);
  });

  it('a runner that throws something that is not an error is the same problem', async () => {
    const thrown: unknown = STUB_SECRET;
    const { lines, text } = await run(
      deps({
        exec: () => {
          throw thrown;
        },
      })
    );
    expect(lines[1]).toContain('could not list vault "YNAB-Automation"');
    expect(text).not.toContain(STUB_SECRET);
  });

  it('output that is not a listing is the same problem', async () => {
    const { lines } = await run(deps({ exec: () => `not json ${STUB_SECRET}` }));
    expect(lines[1]).toContain('could not list vault "YNAB-Automation"');
    expect(lines.join('\n')).not.toContain(STUB_SECRET);
  });

  it('a vault or item name op could misread is refused before any call', async () => {
    let called = false;
    const exec: OpExec = () => {
      called = true;
      return '[]';
    };
    const { lines, status } = await run(
      deps({ exec, location: { vault: '--account', item: LOCATION.item } })
    );
    expect(called).toBe(false);
    expect(status).toBe('problem');
    expect(lines[0]).toBe(
      'problem  1Password: the vault name from YNAB_SYNC_OP_VAULT cannot be passed to op (only ' +
        'letters, digits, spaces, ".", "_", "(", ")" and "-", not first, are allowed). Fix: set ' +
        'YNAB_SYNC_OP_VAULT to the vault that holds the credentials note.'
    );
    const item = await run(deps({ exec, location: { vault: LOCATION.vault, item: 'a/b' } }));
    expect(item.lines[0]).toContain('the item name from YNAB_SYNC_OP_ITEM cannot be passed to op');
    expect(called).toBe(false);
  });
});

// The bound and the no-leak rule on REAL child processes: a stub executable named `op` in a temp
// directory, always called by its ABSOLUTE path. Never by the bare name `op`: under Jest the
// test's `process.env` is a sandboxed copy, so a PATH set here does not reach the child, and the
// bare name would run the machine's real 1Password CLI.
const posixOnly = process.platform === 'win32' ? describe.skip : describe;

posixOnly('the 1Password check against a stub op (real child processes)', () => {
  let binDir = '';
  let stubCount = 0;

  /** A fresh executable `<tmp>/<n>/op` running `body`; run once first (macOS checks a new file). */
  function stubOp(body: string): string {
    stubCount += 1;
    const dir = path.join(binDir, String(stubCount));
    fs.mkdirSync(dir);
    const file = path.join(dir, 'op');
    fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = warm ]; then exit 0; fi\n${body}\n`, {
      mode: 0o755,
    });
    defaultExec(file, ['warm']);
    return file;
  }

  /** The bounded production runner, pointed at `file` instead of whatever `op` PATH finds. */
  const at =
    (file: string, timeoutMs: number): OpExec =>
    (_cmd, args, input) =>
      __opExecWithTimeoutForTests(timeoutMs)(file, args, input);

  beforeAll(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-doctor-op-'));
  });
  afterAll(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it('a signed-in op with the note: ok, and nothing it printed reaches the output', async () => {
    const listingJson = JSON.stringify([
      { id: 'n1', title: LOCATION.item, additional_information: STUB_SECRET },
      { id: 'n2', title: STUB_TITLE, additional_information: STUB_SECRET },
    ]);
    const op = stubOp(`printf '%s' '${listingJson}'\nprintf '${STUB_SECRET}\\n' >&2`);
    const { status, text } = await run(deps({ exec: at(op, 5000) }));
    expect(status).toBe('ok');
    expect(text).not.toContain(STUB_SECRET);
    expect(text).not.toContain(STUB_TITLE);
  });

  it('a stub that is not signed in: the sign-in problem, none of its stderr', async () => {
    const op = stubOp(
      `printf '${STUB_SECRET}\\n'\necho '[ERROR] You are not currently signed in.' >&2\nexit 1`
    );
    const { lines, text } = await run(deps({ exec: at(op, 5000) }));
    expect(lines[1]).toContain('the 1Password CLI is not signed in');
    expect(text).not.toContain(STUB_SECRET);
    expect(text).not.toContain('currently signed in');
  });

  it('an op that never answers, even one that ignores SIGTERM, is stopped at the bound', async () => {
    const op = stubOp(`printf '${STUB_SECRET}\\n'\ntrap '' TERM\nexec sleep 30`);
    const began = performance.now();
    const { lines, text } = await run(deps({ exec: at(op, 300) }));
    const elapsed = performance.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2000);
    expect(lines[1]).toBe(
      `problem  1Password: ${new OpTimeoutError(300).message} Fix: run npm run doctor again and ` +
        'answer the 1Password prompt.'
    );
    expect(text).not.toContain(STUB_SECRET);
  });

  it('an op that is not there: the PATH problem', async () => {
    const missing = path.join(binDir, 'no-such-dir', 'op');
    const { lines } = await run(deps({ exec: at(missing, 5000) }));
    expect(lines[1]).toContain('the 1Password CLI (op) is not installed, or not on PATH');
  });
});
