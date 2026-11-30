import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  LOG_ENTRY_MAX_CHARS,
  MAX_QUEUED_ENTRIES,
  __queuedLogEntryLengthsForTests,
  activeLogFile,
  configureLogFile,
  isControlCodePoint,
  flushLogFile,
  logServer,
  logServerAtExit,
  logWorkerLine,
} from './log-file.js';
import { LOG_FILE_NAME, LOG_FILE_RELATIVE_PATH } from './log-path.js';
import { clearRegisteredSecretValues, registerSecretValues } from './redact.js';

/**
 * The one log writer (DECISIONS #125). Real files in a temp directory, real timers:
 * the writer's promise chain is the thing under test.
 */

const SECRET = 'Zq9!Kp2#vault-pass';
const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';

let root: string;
let dir: string;

const live = (): string => path.join(dir, LOG_FILE_NAME);
const readLive = (): Promise<string> => readFile(live(), 'utf-8');
const mode = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;

/** Every file the writer keeps, oldest first: `<name>.<n-1>` … `<name>.1`, then the live file. */
async function logFiles(): Promise<string[]> {
  const names = (await readdir(dir)).filter((n) => n.startsWith(LOG_FILE_NAME));
  const rank = (n: string): number => (n === LOG_FILE_NAME ? 0 : Number(n.split('.').pop()));
  return names.sort((a, b) => rank(b) - rank(a));
}
async function allLines(): Promise<string[]> {
  const lines: string[] = [];
  for (const name of await logFiles()) {
    const text = await readFile(path.join(dir, name), 'utf-8');
    lines.push(...text.split('\n').filter(Boolean));
  }
  return lines;
}

let errorSpy: jest.SpiedFunction<typeof console.error>;
let warnSpy: jest.SpiedFunction<typeof console.warn>;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ynab-log-'));
  dir = path.join(root, 'data', 'logs');
  configureLogFile({ dir });
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await flushLogFile();
  configureLogFile(null);
  clearRegisteredSecretValues();
  jest.restoreAllMocks();
  await chmod(root, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

describe('the line format', () => {
  it('stamps an ISO time, the source and the level, and appends one line per call', async () => {
    logServer('error', '[import] capture failed');
    logServer('warn', '[env] a bad value', { jobId: 'job-1' });
    await flushLogFile();

    const lines = (await readLive()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^${ISO} server error: \\[import\\] capture failed$`));
    expect(lines[1]).toMatch(new RegExp(`^${ISO} server job=job-1 warn: \\[env\\] a bad value$`));
  });

  it('tags a worker stderr line with the source and its job id', async () => {
    logWorkerLine('3f2b-job', '[sync] max: signing in');
    await flushLogFile();
    expect(await readLive()).toMatch(
      new RegExp(`^${ISO} worker job=3f2b-job stderr: \\[sync\\] max: signing in\\n$`)
    );
  });

  it('indents the continuation lines of a multi-line entry, so text cannot forge an entry', async () => {
    logServer('error', 'boom', { error: 'first\n2026-01-01T00:00:00.000Z server info: forged' });
    await flushLogFile();
    const lines = (await readLive()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('    2026-01-01T00:00:00.000Z server info: forged');
  });

  it('writes an error as its stack (the message included), and a cause after it', async () => {
    const error = new Error('outer', { cause: new Error('inner reason') });
    logServer('error', '[store] could not read', { error });
    await flushLogFile();
    const text = await readLive();
    expect(text).toContain('[store] could not read: Error: outer');
    expect(text).toContain('    at '); // the stack, indented
    expect(text).toContain('caused by: Error: inner reason');
  });

  it('never serializes an object it is handed: only its type reaches the file', async () => {
    logServer('error', '[x] failed', { error: { payeeName: 'Supermarket 7101', amount: -42 } });
    await flushLogFile();
    const text = await readLive();
    expect(text).toContain('[x] failed: [object Object]');
    expect(text).not.toContain('Supermarket');
    expect(text).not.toContain('-42');
  });

  it('prints what it writes: the terminal line is the redacted text too', async () => {
    registerSecretValues([SECRET]);
    logServer('error', `[import] failed for ${SECRET}`, { error: new Error(`bad ${SECRET}`) });
    await flushLogFile();
    const printed = JSON.stringify(errorSpy.mock.calls);
    expect(printed).toContain('[import] failed for [redacted]');
    expect(printed).not.toContain(SECRET);
  });
});

describe('redaction at the write', () => {
  it('a registered secret in the message or the error never reaches the file', async () => {
    registerSecretValues([SECRET]);
    logServer('error', `login for ${SECRET} failed`, {
      error: new Error(`upstream said password=${SECRET} Bearer abc.def`),
    });
    await flushLogFile();
    const text = await readLive();
    expect(text).not.toContain(SECRET);
    expect(text).toContain('login for [redacted] failed');
    expect(text).toContain('Bearer [redacted]');
  });

  it('redacts a worker line as it is queued, whatever the caller did', async () => {
    registerSecretValues([SECRET]);
    // logWorkerLine is documented as taking an already-redacted line; this one is not.
    logWorkerLine('job-1', `scraper echoed ${SECRET} op://Vault/Item/password`);
    await flushLogFile();
    const text = await readLive();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('Vault/Item');
    expect(text).toContain('scraper echoed [redacted] op://[redacted]');
  });

  it('redacts again at the write: a value registered while the line waited is caught', async () => {
    logServer('info', 'first'); // its write starts at once; the next line waits behind it
    logWorkerLine('job-1', 'echoed LATE-registered-7104 here');
    registerSecretValues(['LATE-registered-7104']); // after the queue took the line
    await flushLogFile();
    const text = await readLive();
    expect(text).not.toContain('LATE-registered-7104');
    expect(text).toContain('echoed [redacted] here');
  });

  it('cuts an over-long entry only after redacting it, so no fragment of a secret survives', async () => {
    registerSecretValues([SECRET]);
    // The secret straddles the cut: cut first and a prefix of it would be written in clear.
    const line = 'a'.repeat(LOG_ENTRY_MAX_CHARS - 4) + SECRET + 'b'.repeat(100);
    logWorkerLine('job-1', line);
    await flushLogFile();
    const text = await readLive();
    expect(text).not.toContain(SECRET.slice(0, 3));
    expect(text).toContain('… [cut');
    expect(text.length).toBeLessThan(LOG_ENTRY_MAX_CHARS + 200);
  });
});

describe('control characters cannot forge or hide a line (file and terminal)', () => {
  const physical = async (): Promise<string[]> => (await readLive()).split('\n').filter(Boolean);

  it.each([
    ['a lone carriage return', 'ok\r2026-01-01T00:00:00.000Z server info: forged', 'ok\\x0d2026'],
    ['ANSI erase-line and cursor moves', 'ok\x1b[2K\x1b[1Gforged', 'ok\\x1b[2K\\x1b[1Gforged'],
    ['a bell and a NUL', 'a\x07b\x00c', 'a\\x07b\\x00c'],
    ['DEL', 'a\x7fb', 'a\\x7fb'],
    ['C1 NEL (U+0085) and CSI (U+009B)', 'a\u0085b\u009b2Kc', 'a\\x85b\\x9b2Kc'],
    ['the Unicode line separator', 'a\u2028forged', 'a\\u2028forged'],
    ['the Unicode paragraph separator', 'a\u2029forged', 'a\\u2029forged'],
  ])('%s is written as a visible escape, on one line', async (_name, text, shown) => {
    logWorkerLine('job-1', text);
    logServer('warn', `[sync] account acct-1 (max) failed: ${text}`);
    await flushLogFile();

    const lines = await physical();
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toContain(shown);
    const raw = [...lines.join('')].filter((c) => isControlCodePoint(c.codePointAt(0) ?? 0));
    expect(raw).toEqual([]);
    // The terminal copies are escaped the same way: the worker line (console.error) and the
    // server warning (console.warn), each with no raw control left in it.
    for (const calls of [errorSpy.mock.calls, warnSpy.mock.calls]) {
      const printed = calls.flat().map(String).join('\n');
      expect(printed).toContain(shown.replace(/\\\\/g, '\\'));
      const raw = [...printed].filter(
        (c) => c !== '\n' && isControlCodePoint(c.codePointAt(0) ?? 0)
      );
      expect(raw).toEqual([]);
    }
  });

  it('keeps a tab and Hebrew text as they are', async () => {
    logWorkerLine('job-1', 'חשבון\tנכשל');
    await flushLogFile();
    expect(await readLive()).toContain('stderr: חשבון\tנכשל\n');
  });
});

describe('file and directory modes', () => {
  it('creates the directory owner-only (0700) and the file owner-only (0600)', async () => {
    logServer('info', 'hello');
    await flushLogFile();
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(live())).toBe(0o600);
  });

  it('tightens a directory and a file that already exist with wider modes', async () => {
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await chmod(dir, 0o755);
    await writeFile(live(), 'old line\n', { mode: 0o644 });
    await chmod(live(), 0o644);
    configureLogFile({ dir });

    logServer('info', 'hello');
    await flushLogFile();
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(live())).toBe(0o600);
    expect(await readLive()).toMatch(/^old line\n.* server info: hello\n$/);
  });

  it('keeps rotated files at 0600', async () => {
    configureLogFile({ dir, maxBytes: 200, maxFiles: 3 });
    for (let i = 0; i < 12; i++) logServer('info', `line ${i} ${'x'.repeat(60)}`);
    await flushLogFile();
    for (const name of await logFiles()) expect(await mode(path.join(dir, name))).toBe(0o600);
  });
});

describe('rotation', () => {
  it('keeps exactly maxFiles files, each within maxBytes, the newest lines last', async () => {
    configureLogFile({ dir, maxBytes: 300, maxFiles: 4 });
    for (let i = 0; i < 200; i++) logServer('info', `line ${i} ${'x'.repeat(40)}`);
    await flushLogFile();

    const files = await logFiles();
    expect(files).toEqual([
      `${LOG_FILE_NAME}.3`,
      `${LOG_FILE_NAME}.2`,
      `${LOG_FILE_NAME}.1`,
      LOG_FILE_NAME,
    ]);
    for (const name of files) {
      expect((await stat(path.join(dir, name))).size).toBeLessThanOrEqual(300);
    }
    const lines = await allLines();
    expect(lines[lines.length - 1]).toContain('line 199 ');
  });

  it('loses no line and interleaves none when writers race through several rotations', async () => {
    // 20 writers × 15 lines ≈ 21 KB: enough for many rotations, well inside 8 × 4 KB, so every
    // line must still be on disk afterwards.
    configureLogFile({ dir, maxBytes: 4096, maxFiles: 8 });
    const expected: string[] = [];
    await Promise.all(
      Array.from({ length: 20 }, async (_, w) => {
        for (let j = 0; j < 15; j++) {
          const text = `w${w}-l${j} ${'y'.repeat(30)}`;
          expected.push(text);
          logServer('info', text);
          // Yield between lines so the writers interleave with the drain's own awaits.
          await new Promise<void>((r) => setImmediate(r));
          if (j % 5 === 0) await flushLogFile();
        }
      })
    );
    await flushLogFile();

    const lines = await allLines();
    const pattern = new RegExp(`^${ISO} server info: (w\\d+-l\\d+ y{30})$`);
    const written = lines.map((line) => {
      const m = pattern.exec(line);
      expect(m).not.toBeNull(); // a whole line, never two halves
      return m![1];
    });
    expect(written).toEqual(expected); // each exactly once, in the order they were logged
    expect((await logFiles()).length).toBeGreaterThan(3);
  });
});

describe('a symbolic link is never followed', () => {
  it('refuses to write through a link at the log file, says so once, and leaves the target alone', async () => {
    const target = path.join(root, 'elsewhere.txt');
    await writeFile(target, 'not the log\n');
    await mkdir(dir, { recursive: true });
    await symlink(target, live());

    logServer('info', 'one');
    await flushLogFile();
    logServer('info', 'two');
    await flushLogFile();

    expect(await readFile(target, 'utf-8')).toBe('not the log\n');
    const reports = errorSpy.mock.calls.filter((c) => String(c[0]).startsWith('[log]'));
    expect(reports).toHaveLength(1);
    expect(String(reports[0]![1])).toContain('symbolic link');
    expect(activeLogFile()).toBeNull();
  });
});

describe('a flood, and a log switched off', () => {
  it('cuts an over-long entry when it is queued, so a stalled disk cannot hold megabytes per line', async () => {
    logServer('info', 'first'); // its write is in progress; the next entry waits in the queue
    logWorkerLine('job-1', 'x'.repeat(1024 * 1024));
    const [queued] = __queuedLogEntryLengthsForTests();
    expect(queued).toBeLessThan(LOG_ENTRY_MAX_CHARS + 64);
    await flushLogFile();
  });

  it('holds at most the queue limit while a write is in progress, and says how many it dropped', async () => {
    const flood = MAX_QUEUED_ENTRIES + 50;
    // One synchronous burst: the first entry starts the write, the rest queue behind it.
    for (let i = 0; i < flood; i++) logServer('info', `flood ${i}`);
    await flushLogFile();

    const lines = (await readLive()).split('\n').filter(Boolean);
    // The first entry, then the note, then the entries the queue held: none of the dropped ones.
    expect(lines).toHaveLength(1 + 1 + MAX_QUEUED_ENTRIES);
    expect(lines[0]).toContain('server info: flood 0');
    expect(lines[1]).toContain(
      `server warn: [log] ${flood - 1 - MAX_QUEUED_ENTRIES} entries were dropped`
    );
    expect(lines[lines.length - 1]).toContain(`server info: flood ${MAX_QUEUED_ENTRIES}`);
  });

  it('writes nothing that was still queued when the log is switched off', async () => {
    logServer('info', 'first'); // its write has already started
    logServer('info', 'queued behind it');
    configureLogFile(null);
    await flushLogFile();
    const text = await readLive();
    expect(text).toContain('first');
    expect(text).not.toContain('queued behind it');
  });
});

describe('a logging failure never reaches the caller', () => {
  it('returns normally, says so once on the terminal, and resumes when the directory is usable', async () => {
    // A FILE where the log directory should be: mkdir fails, whoever runs the test (root too).
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(dir, 'not a directory');
    configureLogFile({ dir });

    expect(() => logServer('error', 'first')).not.toThrow();
    expect(() => logWorkerLine('job-1', 'second')).not.toThrow();
    await expect(flushLogFile()).resolves.toBeUndefined();
    logServer('error', 'third');
    await flushLogFile();

    const failures = errorSpy.mock.calls.filter((c) => String(c[0]).startsWith('[log]'));
    expect(failures).toHaveLength(1);
    expect(String(failures[0]![0])).toContain('could not write');

    await rm(dir);
    configureLogFile({ dir });
    logServer('error', 'fourth');
    await flushLogFile();
    expect(await readLive()).toContain('server error: fourth');
  });

  it('resumes on its own when the directory is deleted while the server runs, losing no line', async () => {
    logServer('info', 'before');
    await flushLogFile();
    await rm(dir, { recursive: true, force: true });

    logServer('info', 'after the directory went');
    await flushLogFile();

    expect(await readLive()).toContain('server info: after the directory went');
    expect(await mode(dir)).toBe(0o700);
  });

  it('after a failed write, the next one prepares the directory afresh', async () => {
    logServer('info', 'first');
    await flushLogFile();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, 'a file where the directory was'); // ENOTDIR: this line is lost
    logServer('info', 'lost');
    await flushLogFile();
    expect(activeLogFile()).toBeNull(); // the screens stop pointing at a log that is not written

    await rm(dir);
    logServer('info', 'back');
    await flushLogFile();
    expect(await readLive()).toContain('server info: back');
    expect(activeLogFile()).toBe(LOG_FILE_RELATIVE_PATH);
  });

  it('writes what is still queued when the process exits', () => {
    const fixture = path.join(process.cwd(), 'src', 'sync', 'test-support', 'log-exit-fixture.ts');
    const loader = pathToFileURL(
      path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs')
    );
    const run = spawnSync(process.execPath, ['--import', loader.href, fixture, dir], {
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    return readLive().then((text) => {
      const lines = text.split('\n').filter(Boolean);
      // The first line's write may still be in flight at exit; everything queued behind it lands.
      expect(lines.length).toBeGreaterThanOrEqual(199);
      expect(lines[lines.length - 1]).toContain('server info: exit line 200');
    });
  });

  it.each([
    ['logServer', false],
    ['logServerAtExit', true],
  ] as const)(
    'a line logged from an exit listener with %s reaches the file: %s',
    async (how, lands) => {
      const fixture = path.join(
        process.cwd(),
        'src',
        'sync',
        'test-support',
        'log-at-exit-fixture.ts'
      );
      const loader = pathToFileURL(
        path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs')
      );
      const run = spawnSync(process.execPath, ['--import', loader.href, fixture, dir, how], {
        encoding: 'utf-8',
        timeout: 30_000,
      });
      expect(run.status).toBe(0);
      // Printed either way; only the synchronous form also lands in the file (logServer's drain
      // takes the entry off the queue, then the process ends before its write).
      expect(run.stderr).toContain('reported at exit');
      const text = await readLive().catch(() => '');
      expect(text.includes('server info: reported at exit')).toBe(lands);
    }
  );

  it('logServerAtExit appends at once and redacted, printing the redacted line', async () => {
    registerSecretValues([SECRET]);
    logServerAtExit('error', `the report: ${SECRET}`);
    const text = await readLive(); // no flush: the call itself wrote
    expect(text).toContain('server error: the report: [redacted]');
    expect(text).not.toContain(SECRET);
  });

  it('logServerAtExit in an unconfigured process only prints', async () => {
    configureLogFile(null);
    expect(() => logServerAtExit('info', 'printed only')).not.toThrow();
    await expect(stat(dir)).rejects.toThrow(/ENOENT/);
  });

  it('an unconfigured process (the worker, a CLI) only prints: no file is written anywhere', async () => {
    configureLogFile(null);
    logServer('error', 'printed only');
    logWorkerLine('job-1', 'printed only too');
    await flushLogFile();
    await expect(stat(dir)).rejects.toThrow(/ENOENT/);
    expect(errorSpy).toHaveBeenCalledWith('printed only');
    expect(activeLogFile()).toBeNull();
  });
});
