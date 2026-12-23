import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOG_FILE_RELATIVE_PATH } from './log-path.js';
import type { LogRecord } from './log-record.js';
import { LOGS_USAGE, runLogsCommand } from './logs-command.js';
import { saveTimingReport } from './sync-timings-io.js';
import { buildTimingReport, TIMINGS_DIR } from './sync-timings.js';
import { candidateRow, logRecord, pendingRow, session } from './test-support/index.js';
import type { ImportAttempt } from './types.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const OTHER_TRACE = 'a'.repeat(32);
const JOB = '3f2b0c1e-0000-4000-8000-000000007101';
const SESSION = '2026-12-22T10-00-00_visaCal_7103';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'logs-command-'));
  await mkdir(path.join(root, 'data', 'logs'), { recursive: true });
  await mkdir(path.join(root, 'data', 'sessions'), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writeLog = (records: LogRecord[], tail = ''): Promise<void> =>
  writeFile(
    path.join(root, LOG_FILE_RELATIVE_PATH),
    records.map((r) => `${JSON.stringify(r)}\n`).join('') + tail
  );

async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runLogsCommand(argv, { root, print: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

/** The messages of the records a command matched. */
async function messages(...argv: string[]): Promise<string[]> {
  const { out } = await run(...argv, '--json');
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as LogRecord).msg);
}

describe('failures', () => {
  it('lists the warnings and errors, and explains each code once', async () => {
    const failed = logRecord({
      level: 'error',
      event: 'request.failed',
      msg: 'GET /review failed',
      error: { code: 'REQUEST_UNHANDLED', name: 'TypeError', message: 'x is undefined' },
    });
    await writeLog([
      logRecord({ msg: 'all is well' }),
      failed,
      failed,
      logRecord({ level: 'warn' }),
    ]);
    const { code, out } = await run('failures');
    expect(code).toBe(0);
    expect(out).not.toContain('all is well');
    expect(out).toContain('request.failed [REQUEST_UNHANDLED]: GET /review failed');
    expect(out.match(/Usual cause:/g)).toHaveLength(1);
  });

  it('keeps the newest n', async () => {
    await writeLog(['a', 'b', 'c'].map((msg) => logRecord({ level: 'error', msg })));
    expect(await messages('failures', '2')).toEqual(['b', 'c']);
  });
});

describe('trace and job', () => {
  beforeEach(() =>
    writeLog([
      logRecord({ msg: 'asked', traceId: TRACE }),
      logRecord({ msg: 'started', traceId: TRACE, jobId: JOB }),
      logRecord({ msg: 'worker line', jobId: JOB, service: 'worker', event: 'worker.stderr' }),
      logRecord({ msg: 'unrelated', traceId: OTHER_TRACE }),
    ])
  );

  it('a trace brings the lines of the jobs it started', async () => {
    expect(await messages('trace', TRACE.slice(0, 8))).toEqual(['asked', 'started', 'worker line']);
  });

  it('prints the trace of each record, ready for the next command', async () => {
    expect((await run('job', JOB)).out).toContain(`trace=${TRACE.slice(0, 8)}`);
  });

  it('a job brings the request that started it', async () => {
    expect(await messages('job', JOB)).toEqual(['asked', 'started', 'worker line']);
  });

  it.each([
    ['sync', []],
    ['check', ['checks']],
  ])("shows a %s job's timings, even when no record is left", async (_kind, folder) => {
    const jobId = 'abcdef12-0000-4000-8000-000000007102';
    const start = Date.parse('2026-12-22T10:00:00.000Z');
    const report = buildTimingReport({
      jobId,
      spans: [{ id: 1, name: 'job', startMs: start, endMs: start + 7000, attrs: {} }],
      finishedAt: start + 7000,
    });
    await saveTimingReport(path.join(root, ...TIMINGS_DIR, ...folder), report);
    const { code, out } = await run('job', 'abcdef12');
    expect(code).toBe(0);
    expect(out).toContain(`Timings of job ${jobId}`);
    expect((await run('job', JOB)).out).not.toContain('Timings of job');
  });
});

describe('the steps of a job', () => {
  const step = (
    event: 'worker.step_started' | 'worker.step_ended',
    spanId: string,
    name: string,
    over: Partial<LogRecord> = {}
  ): LogRecord =>
    logRecord({ service: 'worker', event, jobId: JOB, spanId, attrs: { step: name }, ...over });

  it('names the steps that never ended, outermost first: where a killed worker was', async () => {
    await writeLog([
      step('worker.step_started', 'a'.repeat(16), 'job'),
      step('worker.step_started', 'b'.repeat(16), 'setup'),
      step('worker.step_ended', 'b'.repeat(16), 'setup'),
      step('worker.step_started', 'c'.repeat(16), 'account', { provider: 'max' }),
      step('worker.step_started', 'd'.repeat(16), 'fetch', {
        attrs: { step: 'fetch', login: 'Max-A' },
      }),
    ]);
    const { out } = await run('job', JOB);
    expect(out).toContain(`Steps of job ${JOB} with no end: job, account (max), fetch (Max-A)`);
  });

  it('says nothing of it when every step ended, and shows how long each took', async () => {
    await writeLog([
      step('worker.step_started', 'a'.repeat(16), 'job'),
      step('worker.step_ended', 'a'.repeat(16), 'job', { durationMs: 1234 }),
    ]);
    const { out } = await run('job', JOB);
    expect(out).not.toContain('with no end');
    expect(out).toContain('took=1234ms');
  });
});

describe('session', () => {
  const bankRow = {
    date: '2026-12-20',
    amount: -12340,
    description: 'Supermarket 7101',
    type: 'normal',
  } as const;
  const saved = session({
    id: SESSION,
    ynabAccountName: 'Alex card 7103',
    newTransactions: [
      candidateRow({ reviewStatus: 'pending', payeeName: 'Supermarket 7101', provider: bankRow }),
      candidateRow({ reviewStatus: 'approved', payeeName: 'Supermarket 7101', provider: bankRow }),
    ],
    pendingUpdates: [pendingRow({ reviewStatus: 'skipped' })],
  });
  const save = (text: string): Promise<void> =>
    writeFile(path.join(root, 'data', 'sessions', `${SESSION}.json`), text);

  it('prints its state and counts, its records, and nothing of a row', async () => {
    await save(JSON.stringify(saved));
    await writeLog([logRecord({ msg: 'imported', sessionId: SESSION }), logRecord()]);
    const { code, out } = await run('session', SESSION);
    expect(code).toBe(0);
    expect(out).toContain(`Session ${SESSION}: ${saved.status}`);
    expect(out).toContain(`totalFetched ${saved.stats.totalFetched}, matched`);
    expect(out).toContain('newTransactions: 2 (pending 1, approved 1)');
    expect(out).toContain('pendingUpdates: 1 (skipped 1)');
    expect(out).toContain('imported');
    for (const content of ['Supermarket', '12340', 'Alex']) expect(out).not.toContain(content);
  });

  it('finds a session that has no record', async () => {
    await save(JSON.stringify(saved));
    const { code, out } = await run('session', SESSION);
    expect(code).toBe(0);
    expect(out).toContain('no record that names it');
    expect(out).not.toContain('No matching records');
  });

  it('brings the records of the sync that wrote it, and counts its matches by rule', async () => {
    const matchedBy = (['importId', 'importId', 'ledger'] as const).map((rule, i) => ({
      ynabId: `y-${i}`,
      rule,
    }));
    await save(JSON.stringify({ ...saved, jobId: JOB, traceId: TRACE, matchedBy }));
    await writeLog([
      logRecord({ msg: 'signed in', service: 'worker', jobId: JOB }),
      logRecord({ msg: 'asked', traceId: TRACE }),
      logRecord({ msg: 'another job', jobId: '9'.repeat(8) }),
    ]);
    const { out } = await run('session', SESSION);
    expect(out).toContain(`written by job ${JOB}`);
    expect(out).toContain('matched by: importId 2, ledger 1');
    expect(await messages('session', SESSION)).toEqual(['signed in', 'asked']);
  });

  it('tells what each import did, with the records of its trace, and no text of a row', async () => {
    const importAttempts: ImportAttempt[] = [
      {
        at: '2026-12-21T10:00:00.000Z',
        traceId: TRACE,
        created: ['y-1', 'y-2'],
        updated: [],
        errors: [
          { rowId: 'new-1', code: 'IMPORT_ROW_REFUSED', error: 'Payee "Supermarket 7101"' },
          { rowId: 'new-2', code: 'IMPORT_ROW_REFUSED', error: 'Payee "Supermarket 7101"' },
        ],
      },
      { at: '2026-12-21T11:00:00.000Z', created: [], updated: ['y-3'], errors: [] },
      {
        at: '2026-12-21T12:00:00.000Z',
        created: [],
        updated: [],
        errors: [
          {
            rowId: 'batch-create',
            rowIds: ['new-1', 'new-2', 'new-3'],
            code: 'IMPORT_CREATE_REFUSED',
            error: 'YNAB API error (400)',
          },
        ],
      },
    ];
    await save(JSON.stringify({ ...saved, importAttempts }));
    await writeLog([logRecord({ msg: 'POST /transactions', traceId: TRACE })]);
    const { out } = await run('session', SESSION);
    expect(out).toContain(
      `import at 2026-12-21T10:00:00.000Z: created 2, updated 0, failed IMPORT_ROW_REFUSED 2, trace ${TRACE.slice(0, 8)}`
    );
    expect(out).toContain(
      'import at 2026-12-21T11:00:00.000Z: created 0, updated 1, failed none, trace unknown'
    );
    expect(out).toContain('failed IMPORT_CREATE_REFUSED 3,');
    expect(out).not.toContain('Supermarket');
    expect(await messages('session', SESSION)).toEqual(['POST /transactions']);
  });

  it('does not quote a damaged session file', async () => {
    await save('{"payee": Supermarket');
    const { out } = await run('session', SESSION);
    expect(out).toContain('is not valid JSON');
    expect(out).not.toContain('Supermarket');
  });

  it.each(['../../config/accounts', '..', 'a/b'])('refuses %s: an id is not a path', async (id) => {
    expect(await run('session', id)).toMatchObject({ code: 2 });
  });
});

describe('run', () => {
  it('is the newest server run, or the one named', async () => {
    const [a, b] = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'];
    await writeLog([
      logRecord({ event: 'server.started', bootId: a, msg: 'first' }),
      logRecord({ event: 'server.started', bootId: b, msg: 'second' }),
      logRecord({ bootId: b, msg: 'second too' }),
    ]);
    expect(await messages('run')).toEqual(['second', 'second too']);
    expect(await messages('run', a)).toEqual(['first']);
  });
});

describe('what it says when it has little to say', () => {
  it('exits 1 with where it looked, and names older text logs', async () => {
    await writeFile(path.join(root, 'data', 'logs', 'older.log.1'), 'text\n');
    const { code, out } = await run('trace', TRACE);
    expect(code).toBe(1);
    expect(out).toContain('No matching records in');
    expect(out).toContain('Text logs from before the record format');
  });

  it('says how many lines it could not read', async () => {
    await writeLog([logRecord()], '{"v":1,"ts"');
    expect((await run('recent')).out).toContain('1 line(s) of the log could not be read');
  });

  it('names a timing report it cannot read', async () => {
    const dir = path.join(root, ...TIMINGS_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '2026-12-22T10-00-00_abcdef12.json'), '{');
    expect((await run('job', JOB)).out).toContain('Could not read the timing report');
  });

  it.each([[[]], [['nope']], [['trace']], [['trace', 'short']], [['failures', '0']]])(
    'exits 2 with the usage for %j',
    async (argv) => {
      const { code, out } = await run(...argv);
      expect(code).toBe(2);
      expect(out).toContain(LOGS_USAGE);
    }
  );
});
