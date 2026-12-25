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
  REPEAT_LIMIT,
  __queuedLogEntryLengthsForTests,
  activeLogFile,
  configureLogFile,
  isControlCodePoint,
  flushLogFile,
  logAsWorker,
  logEvent,
  logEventAtExit,
  logWorkerLine,
  logWorkerOutput,
  workerRecordLine,
} from './log-file.js';
import { LOG_FILE_NAME, LOG_FILE_RELATIVE_PATH } from './log-path.js';
import type { LogRecord } from './log-record.js';
import { clearRegisteredSecretValues, registerSecretValues } from './redact.js';
import { itemAt, logRecordsOf, readableLog, workerRecordOf } from './test-support/index.js';
import { childOf, newTrace, runWithTrace } from './trace-context.js';

/**
 * The one log writer (DECISIONS #125, #170). Real files in a temp directory, real timers:
 * the writer's promise chain is the thing under test.
 */

const SECRET = 'Zq9!Kp2#vault-pass';
const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';

let root: string;
let dir: string;

const live = (): string => path.join(dir, LOG_FILE_NAME);
const readRaw = (): Promise<string> => readFile(live(), 'utf-8');
/** The live file as a person reads it. The tests about the bytes on disk use `readRaw`. */
const readLive = async (): Promise<string> => readableLog(await readRaw());
const readRecords = async (): Promise<LogRecord[]> => logRecordsOf(await readRaw());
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
    lines.push(...readableLog(text).split('\n').filter(Boolean));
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

/** A printed event for each level: what the writer does is the same for every event. */
const EVENT = {
  error: 'server.uncaught',
  warn: 'worker.leftover_kept',
  info: 'server.stopped',
} as const;

function say(
  level: keyof typeof EVENT,
  msg: string,
  { jobId, ...caught }: { error?: unknown; jobId?: string } = {}
): void {
  const { error } = caught;
  logEvent(EVENT[level], {
    msg,
    jobId,
    ...('error' in caught ? { error, code: 'UNCAUGHT_ERROR' as const } : {}),
  });
}

const sayAtExit = (level: keyof typeof EVENT, msg: string): void =>
  logEventAtExit(EVENT[level], { msg });

describe('the line format', () => {
  it('stamps an ISO time, the source and the level, and appends one line per call', async () => {
    say('error', '[import] capture failed');
    say('warn', '[env] a bad value', { jobId: 'job-1' });
    await flushLogFile();

    const lines = (await readLive()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      new RegExp(`^${ISO} server error server.uncaught: \\[import\\] capture failed$`)
    );
    expect(lines[1]).toMatch(
      new RegExp(`^${ISO} server job=job-1 warn worker.leftover_kept: \\[env\\] a bad value$`)
    );
  });

  it('tags a worker stderr line with the source and its job id', async () => {
    logWorkerLine('3f2b-job', '[sync] max: signing in');
    await flushLogFile();
    expect(await readLive()).toMatch(
      new RegExp(`^${ISO} worker job=3f2b-job stderr: \\[sync\\] max: signing in\\n$`)
    );
  });

  it('indents the continuation lines of a multi-line entry, so text cannot forge an entry', async () => {
    say('error', 'boom', { error: 'first\n2026-01-01T00:00:00.000Z server info: forged' });
    await flushLogFile();
    const lines = (await readLive()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('    2026-01-01T00:00:00.000Z server info: forged');
  });

  it('writes an error as its stack (the message included), and a cause after it', async () => {
    const error = new Error('outer', { cause: new Error('inner reason') });
    say('error', '[store] could not read', { error });
    await flushLogFile();
    const text = await readLive();
    expect(text).toContain('[store] could not read: Error: outer');
    expect(text).toContain('    at '); // the stack, indented
    expect(text).toContain('caused by: Error: inner reason');
  });

  it('never serializes an object it is handed: only its type reaches the file', async () => {
    say('error', '[x] failed', { error: { payeeName: 'Supermarket 7101', amount: -42 } });
    await flushLogFile();
    const text = await readLive();
    expect(text).toContain('[x] failed: [object Object]');
    expect(text).not.toContain('Supermarket');
    expect(text).not.toContain('-42');
  });

  it('prints what it writes: the terminal line is the redacted text too', async () => {
    registerSecretValues([SECRET]);
    say('error', `[import] failed for ${SECRET}`, { error: new Error(`bad ${SECRET}`) });
    await flushLogFile();
    const printed = JSON.stringify(errorSpy.mock.calls);
    expect(printed).toContain('[import] failed for [redacted]');
    expect(printed).not.toContain(SECRET);
  });
});

describe('redaction at the write', () => {
  it('a registered secret in the message or the error never reaches the file', async () => {
    registerSecretValues([SECRET]);
    say('error', `login for ${SECRET} failed`, {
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
    say('info', 'first'); // its write starts at once; the next line waits behind it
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
    // The secret became '[redacted]' (10 characters), of which 4 fit.
    expect(text).toContain('… [cut 106 characters]');
    expect((await readRaw()).length).toBeLessThan(LOG_ENTRY_MAX_CHARS + 400);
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
    say('warn', `[sync] account acct-1 (max) failed: ${text}`);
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
    say('info', 'hello');
    await flushLogFile();
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(live())).toBe(0o600);
  });

  it('tightens a directory and a file that already exist with wider modes', async () => {
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await chmod(dir, 0o755);
    await writeFile(live(), '{"v":0}\n', { mode: 0o644 });
    await chmod(live(), 0o644);
    configureLogFile({ dir });

    say('info', 'hello');
    await flushLogFile();
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(live())).toBe(0o600);
    expect(await readRaw()).toMatch(/^\{"v":0\}\n\{.*"msg":"hello".*\}\n$/);
  });

  it('keeps rotated files at 0600', async () => {
    configureLogFile({ dir, maxBytes: 500, maxFiles: 3 });
    for (let i = 0; i < 12; i++) say('info', `line ${i} ${'x'.repeat(60)}`);
    await flushLogFile();
    for (const name of await logFiles()) expect(await mode(path.join(dir, name))).toBe(0o600);
  });
});

describe('rotation', () => {
  it('keeps exactly maxFiles files, each within maxBytes, the newest lines last', async () => {
    configureLogFile({ dir, maxBytes: 500, maxFiles: 4 });
    for (let i = 0; i < 200; i++) say('info', `line ${i} ${'x'.repeat(40)}`);
    await flushLogFile();

    const files = await logFiles();
    expect(files).toEqual([
      `${LOG_FILE_NAME}.3`,
      `${LOG_FILE_NAME}.2`,
      `${LOG_FILE_NAME}.1`,
      LOG_FILE_NAME,
    ]);
    for (const name of files) {
      expect((await stat(path.join(dir, name))).size).toBeLessThanOrEqual(500);
    }
    const lines = await allLines();
    expect(lines[lines.length - 1]).toContain('line 199 ');
  });

  it('loses no line and interleaves none when writers race through several rotations', async () => {
    // 20 writers × 15 lines ≈ 60 KB: enough for many rotations, well inside 12 × 8 KB, so every
    // line must still be on disk afterwards.
    configureLogFile({ dir, maxBytes: 8192, maxFiles: 12 });
    const expected: string[] = [];
    await Promise.all(
      Array.from({ length: 20 }, async (_, w) => {
        for (let j = 0; j < 15; j++) {
          const text = `w${w}-l${j} ${'y'.repeat(30)}`;
          expected.push(text);
          say('info', text);
          // Yield between lines so the writers interleave with the drain's own awaits.
          await new Promise<void>((r) => setImmediate(r));
          if (j % 5 === 0) await flushLogFile();
        }
      })
    );
    await flushLogFile();

    const lines = await allLines();
    const pattern = new RegExp(`^${ISO} server info server.stopped: (w\\d+-l\\d+ y{30})$`);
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

    say('info', 'one');
    await flushLogFile();
    say('info', 'two');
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
    say('info', 'first'); // its write is in progress; the next entry waits in the queue
    logWorkerLine('job-1', 'x'.repeat(1024 * 1024));
    const [queued] = __queuedLogEntryLengthsForTests();
    expect(queued).toBeLessThan(LOG_ENTRY_MAX_CHARS + 400);
    await flushLogFile();
  });

  it('holds at most the queue limit while a write is in progress, and says how many it dropped', async () => {
    const flood = MAX_QUEUED_ENTRIES + 50;
    // One synchronous burst: the first entry starts the write, the rest queue behind it.
    for (let i = 0; i < flood; i++) say('info', `flood ${i}`);
    await flushLogFile();

    const lines = (await readLive()).split('\n').filter(Boolean);
    // The first entry, then the note, then the entries the queue held: none of the dropped ones.
    expect(lines).toHaveLength(1 + 1 + MAX_QUEUED_ENTRIES);
    expect(lines[0]).toContain('server info server.stopped: flood 0');
    expect(lines[1]).toContain(
      `[log] ${flood - 1 - MAX_QUEUED_ENTRIES} records were lost: the queue was full`
    );
    expect(lines[lines.length - 1]).toContain(
      `server info server.stopped: flood ${MAX_QUEUED_ENTRIES}`
    );
  });

  it('writes nothing that was still queued when the log is switched off', async () => {
    say('info', 'first'); // its write has already started
    say('info', 'queued behind it');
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

    expect(() => say('error', 'first')).not.toThrow();
    expect(() => logWorkerLine('job-1', 'second')).not.toThrow();
    await expect(flushLogFile()).resolves.toBeUndefined();
    say('error', 'third');
    await flushLogFile();

    const failures = errorSpy.mock.calls.filter((c) => String(c[0]).startsWith('[log]'));
    expect(failures).toHaveLength(1);
    expect(String(failures[0]![0])).toContain('could not write');

    await rm(dir);
    configureLogFile({ dir });
    say('error', 'fourth');
    await flushLogFile();
    expect(await readLive()).toContain('server error server.uncaught: fourth');
  });

  it('resumes on its own when the directory is deleted while the server runs, losing no line', async () => {
    say('info', 'before');
    await flushLogFile();
    await rm(dir, { recursive: true, force: true });

    say('info', 'after the directory went');
    await flushLogFile();

    expect(await readLive()).toContain('server info server.stopped: after the directory went');
    expect(await mode(dir)).toBe(0o700);
  });

  it('after a failed write, the next one prepares the directory afresh', async () => {
    say('info', 'first');
    await flushLogFile();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, 'a file where the directory was'); // ENOTDIR: this line is lost
    say('info', 'lost');
    await flushLogFile();
    expect(activeLogFile()).toBeNull(); // the screens stop pointing at a log that is not written

    await rm(dir);
    say('info', 'back');
    await flushLogFile();
    expect(await readLive()).toContain('server info server.stopped: back');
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
      expect(lines[lines.length - 1]).toContain('server info server.stopped: exit line 200');
    });
  });

  it.each([
    ['logEvent', false],
    ['logEventAtExit', true],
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
      // Printed either way; only the synchronous form also lands in the file (logEvent's drain
      // takes the entry off the queue, then the process ends before its write).
      expect(run.stderr).toContain('reported at exit');
      const text = await readLive().catch(() => '');
      expect(text.includes('server info server.stopped: reported at exit')).toBe(lands);
    }
  );

  it('logEventAtExit appends at once and redacted, printing the redacted line', async () => {
    registerSecretValues([SECRET]);
    sayAtExit('error', `the report: ${SECRET}`);
    const text = await readLive(); // no flush: the call itself wrote
    expect(text).toContain('server error server.uncaught: the report: [redacted]');
    expect(text).not.toContain(SECRET);
  });

  it('logEventAtExit in an unconfigured process only prints', async () => {
    configureLogFile(null);
    expect(() => sayAtExit('info', 'printed only')).not.toThrow();
    await expect(stat(dir)).rejects.toThrow(/ENOENT/);
  });

  it('an unconfigured process (the worker, a CLI) only prints: no file is written anywhere', async () => {
    configureLogFile(null);
    say('error', 'printed only');
    logWorkerLine('job-1', 'printed only too');
    await flushLogFile();
    await expect(stat(dir)).rejects.toThrow(/ENOENT/);
    expect(errorSpy).toHaveBeenCalledWith('printed only');
    expect(activeLogFile()).toBeNull();
  });
});

describe('the record on disk (DECISIONS #170)', () => {
  it('is one JSON object per line, whatever the text holds', async () => {
    say('error', 'a "quoted" line\nand a second', { error: new Error('tab\there') });
    await flushLogFile();
    const lines = (await readRaw()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(itemAt(lines, 0))).toMatchObject({
      v: 1,
      event: 'server.uncaught',
      level: 'error',
      service: 'server',
      msg: 'a "quoted" line\nand a second',
      error: { code: 'UNCAUGHT_ERROR', name: 'Error', message: 'tab\there' },
    });
  });

  it("carries the event's catalogue level, its attributes and its code", async () => {
    logEvent('credentials.load_failed', {
      msg: 'locked',
      code: 'CREDENTIALS_LOAD_FAILED',
      error: new Error('op is locked'),
    });
    logEvent('credentials.loaded', { msg: 'ok', attrs: { bankItems: 2 } });
    await flushLogFile();
    const [failed, loaded] = await readRecords();
    expect(failed).toMatchObject({
      level: 'error',
      event: 'credentials.load_failed',
      error: { code: 'CREDENTIALS_LOAD_FAILED', message: 'op is locked' },
    });
    expect(loaded).toMatchObject({ level: 'info', attrs: { bankItems: 2 } });
    expect(loaded).not.toHaveProperty('error');
  });

  it('stamps one boot id on every record, and the trace of the code that logged it', async () => {
    const trace = newTrace();
    runWithTrace(trace, () => say('info', 'inside'));
    say('info', 'outside');
    await flushLogFile();
    const [inside, outside] = await readRecords();
    expect(inside).toMatchObject({ traceId: trace.traceId, spanId: trace.spanId });
    expect(outside).not.toHaveProperty('traceId');
    expect(inside?.bootId).toMatch(/^[0-9a-f]{16}$/);
    expect(outside?.bootId).toBe(inside?.bootId);
  });

  it('redacts a secret that JSON would have escaped past recognition', async () => {
    const quoted = 'pa"ss\\word-7101';
    registerSecretValues([quoted]);
    say('error', `login with ${quoted}`, { error: new Error(`refused ${quoted}`) });
    await flushLogFile();
    const raw = await readRaw();
    expect(raw).not.toContain(JSON.stringify(quoted).slice(1, -1));
    expect(logRecordsOf(raw)[0]?.msg).toBe('login with [redacted]');
  });

  it('starts a record on its own line after one a crash cut short', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(live(), '{"v":1,"ts":"2026-');
    say('info', 'after the crash');
    await flushLogFile();
    const lines = (await readRaw()).split('\n').filter(Boolean);
    expect(lines[0]).toBe('{"v":1,"ts":"2026-');
    expect(JSON.parse(itemAt(lines, 1))).toMatchObject({ msg: 'after the crash' });
  });
});

describe('a record that repeats', () => {
  it('is written with its own trace when a person was shown that trace', async () => {
    configureLogFile({ dir, repeatWindowMs: 40 });
    const traces = Array.from({ length: REPEAT_LIMIT + 15 }, () => newTrace());
    for (const trace of traces) {
      runWithTrace(trace, () => {
        logEvent('route.refused', {
          msg: 'refused',
          code: 'REQUEST_CONFLICT',
          attrs: { method: 'PATCH', route: '/api/x', status: 409 },
        });
      });
    }
    await flushLogFile();
    expect((await readRecords()).map((r) => r.traceId)).toEqual(traces.map((t) => t.traceId));
  });

  it('is written a few times, then counted in one record when the window ends', async () => {
    configureLogFile({ dir, repeatWindowMs: 40 });
    for (let i = 0; i < REPEAT_LIMIT + 7; i++) say('warn', 'the bank did not answer');
    say('warn', 'something else');
    await flushLogFile();
    expect(await readRecords()).toHaveLength(REPEAT_LIMIT + 1);

    await new Promise((r) => setTimeout(r, 120));
    await flushLogFile();
    const last = (await readRecords()).at(-1);
    expect(last).toMatchObject({
      event: 'log.repeated',
      attrs: { of: 'worker.leftover_kept', count: 7 },
    });
    expect(last?.msg).toContain('the bank did not answer');
    expect(warnSpy).toHaveBeenCalledTimes(REPEAT_LIMIT + 8); // the terminal still shows each one
  });

  it('keeps the true count of a text that was cut before it was counted', async () => {
    for (let i = 0; i < REPEAT_LIMIT + 1; i++) {
      say('warn', 'x'.repeat(LOG_ENTRY_MAX_CHARS + 7616));
    }
    logEventAtExit('server.stopped', { msg: 'stopped' });
    const note = (await readRecords()).find((r) => r.event === 'log.repeated');
    expect(note?.msg).toMatch(/^repeated 1 more: x+ … \[cut 7616 characters\]$/);
  });

  it('is told apart by what it is about: another job is another record', async () => {
    for (let i = 0; i < REPEAT_LIMIT + 3; i++) say('warn', 'same text', { jobId: `job-${i}` });
    await flushLogFile();
    expect(await readRecords()).toHaveLength(REPEAT_LIMIT + 3);
  });

  it('starts its count again in the next window', async () => {
    configureLogFile({ dir, repeatWindowMs: 20 });
    for (let i = 0; i < REPEAT_LIMIT; i++) say('warn', 'again');
    await new Promise((r) => setTimeout(r, 80));
    say('warn', 'again');
    await flushLogFile();
    expect(await readRecords()).toHaveLength(REPEAT_LIMIT + 1); // nothing counted, nothing noted
  });

  it('is counted at exit too, when the window has not ended', async () => {
    for (let i = 0; i < REPEAT_LIMIT + 4; i++) say('warn', 'again');
    await flushLogFile();
    logEventAtExit('server.stopped', { msg: 'stopped', attrs: { exitCode: 0 } });
    const records = await readRecords(); // no flush: written synchronously
    expect(records.map((r) => r.event)).toContain('server.stopped');
    expect(records.find((r) => r.event === 'log.repeated')?.attrs).toMatchObject({ count: 4 });
  });
});

describe('a gap in the log is said', () => {
  it('counts what could not be written, and writes the count when it can again', async () => {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(dir, 'a file where the directory should be');
    for (const text of ['one', 'two', 'three']) {
      say('info', text);
      await flushLogFile(); // each a failed write of its own
    }
    await rm(dir);
    say('info', 'back');
    await flushLogFile();

    const [gap, back] = await readRecords();
    expect(gap).toMatchObject({
      event: 'log.records_lost',
      level: 'warn',
      error: { code: 'LOG_RECORDS_LOST' },
      attrs: { count: 3 },
    });
    expect(back?.msg).toBe('back');

    say('info', 'later');
    await flushLogFile();
    expect(await readRecords()).toHaveLength(3); // said once
  });
});

describe("the worker's own records (DECISIONS #173)", () => {
  /** What the server does with a line of the worker's stderr. */
  const receive = async (line: string, jobId = 'job-1'): Promise<LogRecord[]> => {
    logWorkerOutput(jobId, line);
    await flushLogFile();
    return readRecords();
  };
  /** A worker's line with parts of its record replaced, as only a broken or forged one is. */
  const altered = (over: Record<string, unknown>): string => {
    const line = workerRecordLine('worker.started', { msg: 'started', attrs: { pid: 4242 } });
    const at = line.indexOf('{');
    return line.slice(0, at) + JSON.stringify({ ...JSON.parse(line.slice(at)), ...over });
  };

  it('cross as one line of text and are written as a record of the job, in its trace', async () => {
    const job = newTrace();
    const step = childOf(job);
    const line = runWithTrace(step, () =>
      workerRecordLine('worker.crashed', {
        msg: '[sync-cli] uncaught exception',
        error: new TypeError('two\nlines', { cause: new Error('the reason') }),
        code: 'WORKER_CRASHED',
        attrs: { origin: 'uncaughtException' },
      })
    );
    expect(line).not.toContain('\n');

    const record = itemAt(await runWithTrace(job, () => receive(line)), 0);

    expect(record).toMatchObject({
      service: 'worker',
      event: 'worker.crashed',
      level: 'error',
      jobId: 'job-1',
      traceId: job.traceId,
      spanId: step.spanId,
      parentSpanId: job.spanId,
      attrs: { origin: 'uncaughtException' },
      error: { code: 'WORKER_CRASHED', name: 'TypeError', message: 'two\nlines' },
    });
    expect(record.error?.stack).toContain('log-file.test');
    expect(record.error?.causes).toMatchObject([{ message: 'the reason' }]);
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('uncaught exception');
  });

  it("take the server's run and job, never the ones the line names", async () => {
    say('info', 'the server');
    const forged = altered({ bootId: 'f'.repeat(16), jobId: 'other', service: 'server' });
    const [server, record] = await receive(forged);
    expect(record).toMatchObject({ jobId: 'job-1', service: 'worker', bootId: server?.bootId });
  });

  it("stay in the job's trace when the worker had none to give", async () => {
    const job = newTrace();
    const [record] = await runWithTrace(job, () => receive(altered({})));
    expect(record).toMatchObject({ traceId: job.traceId, spanId: job.spanId });
  });

  it.each([
    ['an event that is not in the catalogue', { event: 'no.such' }],
    ['an event only the server may write', { event: 'server.stopped' }],
    ["a level that is not the event's own", { level: 'error' }],
    ['an unknown error code', { error: { code: 'NOPE', message: 'x' } }],
    ['a duration that is not a number', { durationMs: 'long' }],
    ['a provider that is not text', { provider: { name: 'x' } }],
  ])('are kept as plain text when they carry %s', async (_what, over) => {
    const [record] = await receive(altered(over));
    expect(record).toMatchObject({ event: 'worker.stderr', jobId: 'job-1' });
  });

  it('are found behind a text that a library printed without ending its line', async () => {
    const records = await receive(`progress 50%${altered({})}`);
    expect(records.map((r) => [r.event, r.msg])).toEqual([
      ['worker.stderr', 'progress 50%'],
      ['worker.started', 'started'],
    ]);
  });

  it('are kept as plain text when the worker died in the middle of one', async () => {
    const line = altered({});
    const [record] = await receive(line.slice(0, line.length / 2));
    expect(record).toMatchObject({ event: 'worker.stderr' });
  });

  it("drop a span id of another shape, and keep the job's trace", async () => {
    const job = newTrace();
    const forged = altered({ traceId: 'x', spanId: 'not hex', parentSpanId: '1' });
    const [record] = await runWithTrace(job, () => receive(forged));
    expect(record).toMatchObject({ traceId: job.traceId, spanId: job.spanId });
  });

  it('never carry a secret, on either side', async () => {
    registerSecretValues([SECRET]);
    const line = workerRecordLine('worker.crashed', {
      msg: `at ${SECRET}`,
      error: new Error(SECRET),
      code: 'WORKER_CRASHED',
    });
    expect(line).not.toContain(SECRET);
    clearRegisteredSecretValues();
    // Known to the server only: the worker could not have taken it out.
    const open = altered({ msg: 'the late-secret-value was typed' });
    registerSecretValues(['late-secret-value']);
    await receive(open);
    expect(await readRaw()).not.toContain('late-secret-value');
  });

  it('reach only the file when the event says so', async () => {
    await receive(altered({}));
    expect(errorSpy).not.toHaveBeenCalled();
    expect(await readRecords()).toHaveLength(1);
  });

  it('leave an ordinary line as it was', async () => {
    const [record] = await receive('[sync] max: signing in');
    expect(record).toMatchObject({ event: 'worker.stderr', msg: '[sync] max: signing in' });
  });
});

describe('in a worker process: `logAsWorker` hands the server its events', () => {
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    configureLogFile(null);
    logAsWorker((line) => lines.push(line));
  });
  afterEach(() => logAsWorker(null));

  it('writes an event the worker may write as a record line, code and stack included', () => {
    logEvent('store.file_unusable', {
      msg: '[store] could not read ledger.json',
      code: 'STORE_FILE_UNUSABLE',
      error: new Error('no access'),
      attrs: { file: 'ledger.json', problem: 'unreadable' },
    });
    expect(lines).toHaveLength(1);
    expect(workerRecordOf(itemAt(lines, 0))).toMatchObject({
      event: 'store.file_unusable',
      level: 'error',
      service: 'worker',
      error: { code: 'STORE_FILE_UNUSABLE', message: 'no access' },
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('writes the text of an event whose record cannot be built, and never loses it', () => {
    const error = new Error('x');
    Object.defineProperty(error, 'message', { value: Symbol('no text') });
    logEvent('worker.account_failed', {
      msg: '[sync] max:\nfailed',
      code: 'ACCOUNT_FAILED',
      error,
    });
    expect(lines).toEqual(['[sync] max: failed']);
  });

  it('prints any other event as text, because the server would refuse its record', () => {
    logEvent('server.stopped', { msg: 'only a text' });
    expect(lines).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('only a text');
  });
});
