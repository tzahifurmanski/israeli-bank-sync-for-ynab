import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordsLoggedBy } from '../sync/test-support/index.js';
import {
  DEMO_OP_REFUSED,
  OpTimeoutError,
  __opExecWithTimeoutForTests,
  defaultExec,
  type OpExec,
} from '../credentials/op-exec.js';
import {
  planCredentialSources,
  type AccountsCredentialConfig,
} from '../credentials/credential-plan.js';
import { runDoctor } from './doctor.js';
import { onePasswordCheck, type OnePasswordDeps } from './doctor-op.js';

const LOCATION = { vault: 'YNAB-Automation', item: 'YNAB-Sync-Credentials' };

/** Two logins and OneZero, all in the app's vault under their own names. */
const CONFIG: AccountsCredentialConfig = {
  mappings: [{ provider: 'max' }, { provider: 'hapoalim' }, { provider: 'oneZero' }],
};
const TOKEN_ITEM = `${LOCATION.item}-tokens`;
const ALL = ['ynab_api_token', 'Max', 'Hapoalim', 'OneZero', TOKEN_ITEM];

const planOf =
  (config: AccountsCredentialConfig, location = LOCATION): OnePasswordDeps['plan'] =>
  async () =>
    planCredentialSources(config, location);

/** What a stub prints that the doctor must never repeat: a value-looking line and item metadata. */
const STUB_SECRET = 'ibs-doctor-stub-concealed-value';
const STUB_TITLE = 'ibs-doctor-other-item-title';

function deps(overrides: Partial<OnePasswordDeps> = {}): OnePasswordDeps {
  return {
    skip: false,
    demo: false,
    exec: () => '[]',
    plan: planOf(CONFIG),
    appVault: LOCATION.vault,
    ...overrides,
  };
}

/** Default fields per login title so existing tests pass field checks while carrying STUB_SECRET values. */
const DEFAULT_LOGIN_FIELDS: Record<string, string[]> = {
  Max: ['username', 'password'],
  Hapoalim: ['userCode', 'password'],
  OneZero: ['email', 'password'],
  Isracard: ['id', 'card6Digits', 'password'],
  'Bank (Alex)': ['userCode', 'password'],
};

function itemJson(
  item: string,
  itemFields: Readonly<Record<string, Array<{ id?: string; label?: string; value?: string }>>>
): string {
  const fields =
    itemFields[item] ??
    (DEFAULT_LOGIN_FIELDS[item] ?? ['username', 'password']).map((name) => ({
      id: name,
      label: name,
      type: 'CONCEALED',
      value: STUB_SECRET,
    }));
  return JSON.stringify({ id: item, title: item, fields });
}

/** A fake runner that answers `op item list` and `op item get`, and records each call. */
function listing(
  titles: string[],
  itemFields: Readonly<Record<string, Array<{ id?: string; label?: string; value?: string }>>> = {}
): { exec: OpExec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: OpExec = (_cmd, args) => {
    calls.push(args);
    if (args[0] === 'item' && args[1] === 'get') {
      return itemJson(args[2] ?? '', itemFields);
    }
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

/** A fake runner with a listing per vault: `[id, title]` pairs. */
function vaults(
  content: Record<string, Array<[string, string]>>,
  itemFields: Readonly<Record<string, Array<{ id?: string; label?: string; value?: string }>>> = {}
): {
  exec: OpExec;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: OpExec = (_cmd, args) => {
    calls.push(args);
    if (args[0] === 'item' && args[1] === 'get') {
      return itemJson(args[2] ?? '', itemFields);
    }
    const items = content[args[3] ?? ''];
    if (items === undefined) throw execError(`[ERROR] "${args[3]}" isn't a vault in this account.`);
    return JSON.stringify(
      items.map(([id, title]) => ({ id, title, additional_information: STUB_SECRET }))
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
  it('lists the vault and checks each login item fields without repeating values', async () => {
    const { exec, calls } = listing([...ALL, STUB_TITLE]);
    const { lines, status, text } = await run(deps({ exec }));
    expect(calls).toEqual([
      ['item', 'list', '--vault', 'YNAB-Automation', '--format', 'json'],
      ['item', 'get', 'Max', '--vault', 'YNAB-Automation', '--format', 'json'],
      ['item', 'get', 'Hapoalim', '--vault', 'YNAB-Automation', '--format', 'json'],
      ['item', 'get', 'OneZero', '--vault', 'YNAB-Automation', '--format', 'json'],
    ]);
    expect(status).toBe('ok');
    expect(lines[1]).toBe(
      'ok       1Password: the 1Password CLI is signed in, and the YNAB token and 3 logins are ' +
        'in vault "YNAB-Automation", with every login field in place.'
    );
    expect(text).not.toContain(STUB_SECRET);
  });

  it('says before it runs that 1Password may ask, and how to skip it', async () => {
    const { lines } = await run(deps({ exec: listing(ALL).exec }));
    expect(lines[0]).toBe(
      'note     1Password: next, op item list --vault "YNAB-Automation" and op item get on each ' +
        'login (the CLI returns item JSON; only field IDs and labels are kept, and values are ' +
        'discarded without printing or logging). 1Password may ask you to approve access. To ' +
        'skip this check: npm run doctor -- --no-op'
    );
  });

  it('each login in its own vault: one call per vault, all named first, by title or ID', async () => {
    const maxId = 'abcdefghijklmnopqrstuvwxyz';
    const { exec, calls } = vaults({
      'YNAB-Automation': [
        ['i1', 'ynab_api_token'],
        ['i2', TOKEN_ITEM],
        ['i3', 'OneZero'],
      ],
      Family: [['i4', 'Bank (Alex)']],
      Private: [[maxId, STUB_TITLE]],
    });
    const { lines, status } = await run(
      deps({
        exec,
        plan: planOf({
          ...CONFIG,
          logins: {
            Hapoalim: { vault: 'Family', item: 'Bank (Alex)' },
            Max: { vault: 'Private', item: maxId },
          },
        }),
      })
    );
    expect(
      calls
        .filter((args) => args[1] === 'list')
        .map((args) => args[3])
        .sort()
    ).toEqual(['Family', 'Private', 'YNAB-Automation']);
    for (const vault of ['Family', 'Private', 'YNAB-Automation']) {
      expect(lines[0]).toContain(`op item list --vault "${vault}"`);
    }
    expect(status).toBe('ok');
    expect(lines[1]).toContain('the YNAB token and 3 logins are in vaults ');
  });

  it('finds a title in another case, as op does', async () => {
    const { status } = await run(deps({ exec: listing(ALL.map((t) => t.toUpperCase())).exec }));
    expect(status).toBe('ok');
  });

  it('a missing login is a problem naming it, where it was looked for, and the setting', async () => {
    const { lines, status } = await run(
      deps({ exec: listing(ALL.filter((t) => t !== 'Max')).exec })
    );
    expect(status).toBe('problem');
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI is signed in, but there is no item "Max" in vault ' +
        '"YNAB-Automation" (the login "Max"). Fix: create the item, or say where it is under ' +
        '"logins" in config/accounts.json (README, "Set up").'
    );
  });

  it('names every missing item at once', async () => {
    const { lines } = await run(deps({ exec: listing(['OneZero']).exec }));
    expect(lines[1]).toContain('no item "Max" in vault "YNAB-Automation" (the login "Max")');
    expect(lines[1]).toContain('no item "Hapoalim" in vault');
    expect(lines[1]).toContain('no item "ynab_api_token" in vault');
  });

  it('a missing YNAB token item says how to point at another one', async () => {
    const { lines, status } = await run(
      deps({ exec: listing(ALL.filter((t) => t !== 'ynab_api_token')).exec })
    );
    expect(status).toBe('problem');
    expect(lines[1]).toContain('(the YNAB token)');
    expect(lines[1]).toContain('Fix: create the item, or set YNAB_TOKEN_REF');
  });

  it('two items of one name: a problem, because op cannot tell which to read', async () => {
    const { lines, status } = await run(deps({ exec: listing([...ALL, 'Max']).exec }));
    expect(status).toBe('problem');
    expect(lines[1]).toContain('2 items "Max" in vault "YNAB-Automation" (the login "Max")');
    expect(lines[1]).toContain('use the ID of the right one');
  });

  it('no saved OneZero token yet is ok: it will ask for a code once', async () => {
    const { lines, status } = await run(
      deps({ exec: listing(ALL.filter((t) => t !== TOKEN_ITEM)).exec })
    );
    expect(status).toBe('ok');
    expect(lines[1]).toContain('OneZero will ask for a code once');
  });

  it('a mistake in "logins" is a problem that says so, and no op command runs', async () => {
    const { exec, calls } = listing(ALL);
    const { lines, status } = await run(
      deps({ exec, plan: planOf({ ...CONFIG, logins: { Maxx: { vault: 'Family' } } }) })
    );
    expect(calls).toEqual([]);
    expect(status).toBe('problem');
    expect(lines[0]).toContain('the "logins" entry "Maxx" matches no account');
  });

  it('never repeats anything op printed: not another title, not item metadata', async () => {
    const { text } = await run(deps({ exec: listing([STUB_TITLE]).exec }));
    expect(text).not.toContain(STUB_TITLE);
    expect(text).not.toContain(STUB_SECRET);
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
        'and every login in place. Fix: run npm run doctor without --no-op.'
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
        'it, or set YNAB_SYNC_OP_VAULT to the vault that holds the YNAB token and your logins.'
    );
  });

  it('a login whose item lacks card6Digits is a problem naming the login, the field, and the fix', async () => {
    const { exec } = listing(['ynab_api_token', 'Isracard'], {
      Isracard: [
        { id: 'id', label: 'id', value: STUB_SECRET },
        { id: 'password', label: 'password', value: STUB_SECRET },
      ],
    });
    const { lines, status, text } = await run(
      deps({
        exec,
        plan: planOf({ mappings: [{ provider: 'isracard' }] }),
      })
    );
    expect(status).toBe('problem');
    expect(lines[1]).toContain(
      'no field "card6Digits" on item "Isracard" in vault "YNAB-Automation" (the login "Isracard")'
    );
    expect(lines[1]).toContain('add the field to the item in 1Password, or map it under "logins"');
    expect(text).not.toContain(STUB_SECRET);
  });

  it('matches a field by id or label, including mapped field names under logins', async () => {
    const { exec } = listing(['ynab_api_token', 'Isracard'], {
      Isracard: [
        { id: 'custom-id', label: 'id', value: STUB_SECRET },
        { id: 'cardnum', value: STUB_SECRET },
        { label: 'password', value: STUB_SECRET },
      ],
    });
    const { status, text } = await run(
      deps({
        exec,
        plan: planOf({
          mappings: [{ provider: 'isracard' }],
          logins: { Isracard: { fields: { card6Digits: 'cardnum' } } },
        }),
      })
    );
    expect(status).toBe('ok');
    expect(text).not.toContain(STUB_SECRET);
  });

  it('matches field labels and ids case-insensitively, as 1Password secret references do', async () => {
    const { exec } = listing(['ynab_api_token', 'Isracard'], {
      Isracard: [
        { id: 'rand1', label: 'ID', value: STUB_SECRET },
        { id: 'rand2', label: 'Card6Digits', value: STUB_SECRET },
        { id: 'PASSWORD', value: STUB_SECRET },
      ],
    });
    const { status, text } = await run(
      deps({
        exec,
        plan: planOf({ mappings: [{ provider: 'isracard' }] }),
      })
    );
    expect(status).toBe('ok');
    expect(text).not.toContain(STUB_SECRET);
  });

  it('does not call op item get for a missing login item', async () => {
    const { exec, calls } = listing(ALL.filter((t) => t !== 'Max'));
    const { status } = await run(deps({ exec }));
    expect(status).toBe('problem');
    expect(calls.some((args) => args[1] === 'get' && args[2] === 'Max')).toBe(false);
  });

  it('op item get returning non-JSON is a problem that never repeats its output', async () => {
    const exec: OpExec = (_cmd, args) => {
      if (args[1] === 'get') return `bad json ${STUB_SECRET}`;
      return JSON.stringify(ALL.map((title, i) => ({ id: `id${i}`, title })));
    };
    const { lines, status, text } = await run(deps({ exec }));
    expect(status).toBe('problem');
    expect(lines[1]).toContain('could not read login "Max" in vault "YNAB-Automation"');
    expect(text).not.toContain(STUB_SECRET);
  });

  it('a vault named in "logins" that does not exist points at the setting', async () => {
    const { exec } = vaults({ 'YNAB-Automation': ALL.map((t) => [t, t]) });
    const { lines } = await run(
      deps({ exec, plan: planOf({ ...CONFIG, logins: { Max: { vault: 'Famly' } } }) })
    );
    expect(lines[1]).toBe(
      'problem  1Password: the 1Password CLI found no vault named "Famly". Fix: correct the ' +
        '"vault" of "Max" under "logins" in config/accounts.json.'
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

  it('a vault name op could misread is refused before any call', async () => {
    const { exec, calls } = listing(ALL);
    const { lines, status } = await run(
      deps({ exec, plan: planOf(CONFIG, { vault: '--account', item: LOCATION.item }) })
    );
    expect(calls).toEqual([]);
    expect(status).toBe('problem');
    expect(lines[0]).toContain('not checked: YNAB_SYNC_OP_VAULT: Invalid 1Password vault name');
    expect(lines[0]).toContain('For any other name, use the 1Password ID.');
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

  it('a signed-in op with every item: ok, and no field value reaches the output or log', async () => {
    const listingJson = JSON.stringify([
      ...ALL.map((title) => ({ id: title, title, additional_information: STUB_SECRET })),
      { id: 'n2', title: STUB_TITLE, additional_information: STUB_SECRET },
    ]);
    const itemPayload = JSON.stringify({
      id: 'item-1',
      title: 'login',
      fields: [
        { id: 'username', label: 'username', value: STUB_SECRET },
        { id: 'userCode', label: 'userCode', value: STUB_SECRET },
        { id: 'email', label: 'email', value: STUB_SECRET },
        { id: 'password', label: 'password', value: STUB_SECRET },
      ],
    });
    const op = stubOp(
      `if [ "$2" = get ]; then printf '%s' '${itemPayload}'; else printf '%s' '${listingJson}'; fi\nprintf '${STUB_SECRET}\\n' >&2`
    );
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const records = await recordsLoggedBy(async () => {
      result = await run(deps({ exec: at(op, 5000) }));
    });
    expect(result?.status).toBe('ok');
    expect(result?.text).not.toContain(STUB_SECRET);
    expect(result?.text).not.toContain(STUB_TITLE);
    expect(JSON.stringify(records)).not.toContain(STUB_SECRET);
    expect(JSON.stringify(records)).not.toContain(STUB_TITLE);
  });

  it('a stub op where a login lacks card6Digits reports the missing field and never leaks values to output or log', async () => {
    const listingJson = JSON.stringify([
      { id: 'y1', title: 'ynab_api_token', additional_information: STUB_SECRET },
      { id: 'i1', title: 'Isracard', additional_information: STUB_SECRET },
    ]);
    const itemPayload = JSON.stringify({
      id: 'i1',
      title: 'Isracard',
      fields: [
        { id: 'id', label: 'id', value: STUB_SECRET },
        { id: 'password', label: 'password', value: STUB_SECRET },
      ],
    });
    const op = stubOp(
      `if [ "$2" = get ]; then printf '%s' '${itemPayload}'; else printf '%s' '${listingJson}'; fi`
    );
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const records = await recordsLoggedBy(async () => {
      result = await run(
        deps({
          exec: at(op, 5000),
          plan: planOf({ mappings: [{ provider: 'isracard' }] }),
        })
      );
    });
    expect(result?.status).toBe('problem');
    expect(result?.lines[1]).toContain('Isracard');
    expect(result?.lines[1]).toContain('card6Digits');
    expect(result?.text).not.toContain(STUB_SECRET);
    expect(JSON.stringify(records)).not.toContain(STUB_SECRET);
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
