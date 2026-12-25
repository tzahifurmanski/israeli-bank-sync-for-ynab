import { afterEach, describe, expect, it } from '@jest/globals';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import {
  describeThrown,
  formatRecord,
  isMachineId,
  LOG_ENTRY_MAX_CHARS,
  parseLogRecord,
  resealRecord,
  sealRecord,
  shortenHome,
  type LogRecord,
} from './log-record.js';
import { clearRegisteredSecretValues, registerSecretValues } from './redact.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const JOB = '3f2b0c1e-0000-4000-8000-000000007101';

const ERROR = { code: 'UNCAUGHT_ERROR', message: 'x' };

const record = (over: Partial<LogRecord> = {}): LogRecord => ({
  v: 1,
  ts: '2026-12-22T10:00:00.000Z',
  level: 'info',
  event: 'server.stopped',
  msg: 'hello',
  service: 'server',
  bootId: '00f067aa0ba902b7',
  ...over,
});

afterEach(() => clearRegisteredSecretValues());

describe('isMachineId', () => {
  it.each([TRACE, '00f067aa0ba902b7', JOB, 'a'.repeat(40)])('accepts %s', (id) => {
    expect(isMachineId(id)).toBe(true);
  });
  it.each([
    ['a card number', '4580123412341234'],
    ['a word', 'password'],
    ['upper case', TRACE.toUpperCase()],
    ['another length', TRACE.slice(1)],
    ['a session id', '2026-02-07T14-30-07_visaCal_7103'],
  ])('refuses %s', (_name, value) => {
    expect(isMachineId(value)).toBe(false);
  });
});

describe('sealRecord', () => {
  it('keeps a machine id whole although a short secret occurs inside it', () => {
    registerSecretValues(['4736', '7101']);
    const sealed = sealRecord(record({ traceId: TRACE, jobId: JOB, msg: 'code 4736' }));
    expect(sealed).toMatchObject({ traceId: TRACE, jobId: JOB, msg: 'code [redacted]' });
  });

  it('redacts a machine id that is itself a registered secret, in an id field and an id attribute', () => {
    registerSecretValues([JOB, TRACE]);
    const sealed = sealRecord(
      record({ event: 'server.previous_run_unclean', jobId: JOB, attrs: { previousBootId: TRACE } })
    );
    expect(sealed.jobId).toBe('[redacted]');
    expect(JSON.stringify(sealed)).not.toContain(TRACE);
  });

  it('writes a list of ids as one text, each one kept or redacted like an id by itself', () => {
    registerSecretValues(['4736', JOB, 'hunter22']);
    const sealed = sealRecord({
      ...record({ event: 'import.accepted' }),
      attrs: { ids: [TRACE, JOB, 'hunter22'] },
    });
    expect(sealed.attrs).toEqual({ ids: `${TRACE} [redacted] [redacted]` });
    // Sealed again as the text it now is, for a secret learned since.
    expect(resealRecord(sealed).attrs).toEqual(sealed.attrs);
  });

  it('redacts an id field that is not a machine id', () => {
    registerSecretValues(['hunter22']);
    expect(sealRecord(record({ jobId: 'hunter22' })).jobId).toBe('[redacted]');
  });

  it('redacts every text: the message, the error, its causes, the provider and the attributes', () => {
    registerSecretValues(['hunter22']);
    const sealed = sealRecord(
      record({
        event: 'request.failed',
        msg: 'hunter22',
        provider: 'hunter22',
        attrs: { route: 'hunter22' },
        error: describeThrown(
          new Error('hunter22', { cause: new Error('hunter22') }),
          'REQUEST_UNHANDLED'
        ),
      })
    );
    expect(JSON.stringify(sealed)).not.toContain('hunter22');
    expect(sealed.error?.causes?.[0]?.message).toBe('[redacted]');
  });

  it('drops an attribute the event does not declare, and one of the wrong type', () => {
    const sealed = sealRecord(
      record({
        event: 'server.stopped',
        attrs: { exitCode: 0, uptimeMs: 'long', payeeName: 'Supermarket 7101', toString: 'x' },
      })
    );
    expect(sealed.attrs).toEqual({ exitCode: 0 });
  });

  it('drops a field that is not part of a record', () => {
    const extra = { ...record(), row: { payee: 'Supermarket 7101' } };
    expect(sealRecord(extra)).toEqual(record());
  });

  it('seals again without cutting again, so the count of cut characters stays true', () => {
    const once = sealRecord(record({ msg: `a\x1b[2K ${'x'.repeat(20_000)}`, provider: 'visaCal' }));
    expect(once.msg).toMatch(/ … \[cut 3\d{3} characters\]$/);
    expect(resealRecord(once)).toEqual(once);
  });

  it('seals again with the secrets known by then', () => {
    const once = sealRecord(record({ msg: 'late hunter22' }));
    registerSecretValues(['hunter22']);
    expect(resealRecord(once).msg).toBe('late [redacted]');
  });

  it('leaves no start of a secret that became known after a cut went through it', () => {
    const late = 'late-hunter22-secret';
    const line = 'a'.repeat(LOG_ENTRY_MAX_CHARS - 12) + late + 'b'.repeat(100);
    const once = sealRecord(record({ msg: line }));
    registerSecretValues([late]);
    const { msg } = resealRecord(once);
    expect(msg).toMatch(/a\[redacted\] … \[cut 108 characters\]$/);
  });
});

describe('a file that is not valid JSON', () => {
  const parseError = (text: string): Error => {
    try {
      JSON.parse(text);
    } catch (error) {
      return error as Error;
    }
    throw new Error('it parsed');
  };

  // Node quotes a piece of what it could not parse: of a session file, that can be a payee.
  it.each([
    ['a piece of a long file', '{"rows": [{"payee": Planted Market, "memo": "x"}], "status": "y"}'],
    ['all of a short file', 'Planted'],
    [
      'a piece with quotes and a line break',
      '{"rows": [1, 2, 3], "x": "y", "p": Planted\n"Market" }',
    ],
  ])('keeps the message without %s', (_name, text) => {
    const error = parseError(text);
    for (const sealed of [
      sealRecord(record({ error: describeThrown(error, 'UNCAUGHT_ERROR') })),
      sealRecord(record({ msg: `could not read the file: ${error.message}` })),
    ]) {
      expect(JSON.stringify(sealed)).not.toMatch(/Plan|Mark/);
      expect(JSON.stringify(resealRecord(sealed))).toBe(JSON.stringify(sealed));
    }
  });

  it('says what was wrong with it all the same', () => {
    const { message } = describeThrown(parseError('{"payee": Planted Market}'), 'UNCAUGHT_ERROR');
    expect(sealRecord(record({ msg: message })).msg).toBe(
      "Unexpected token 'P', [quoted text left out] is not valid JSON"
    );
  });
});

describe("YNAB's own words in a refusal", () => {
  const refusal = (): Error =>
    new Error('YNAB API error (400): Corner Shop -123450\nis not a valid row');

  it('are left out of the message, the error, its stack and its causes; the status stays', () => {
    const thrown = new Error('import failed', { cause: refusal() });
    const sealed = sealRecord(
      record({
        msg: `[sync] account failed [auth]: ${refusal().message}`,
        error: describeThrown(thrown, 'UNCAUGHT_ERROR'),
      })
    );
    const direct = sealRecord(record({ error: describeThrown(refusal(), 'UNCAUGHT_ERROR') }));
    const text = JSON.stringify([sealed, direct]);
    expect(text).not.toMatch(/Corner Shop|123450|valid row/);
    expect(sealed.msg).toContain('[auth]: YNAB API error (400)');
    expect(direct.error?.message).toContain('YNAB API error (400)');
    // The frames after it are the reason a stack is kept.
    expect(direct.error?.stack).toMatch(/\n\s+at /);
    expect(resealRecord(direct)).toEqual(direct);
  });
});

describe("a request the scraper library quotes in its error (the library's own wording)", () => {
  const sealedText = (message: string): string => {
    const error = new Error(message);
    const sealed = sealRecord(
      record({ msg: message, error: describeThrown(error, 'UNCAUGHT_ERROR') })
    );
    expect(sealed.error?.stack).toMatch(/\n\s+at /); // the real frames stay
    return JSON.stringify(sealed);
  };

  it('keeps the address without its query, which can hold an account number', () => {
    const text = sealedText(
      'Automation detected and blocked by server. Status: 429, URL: ' +
        'https://bank.example/current-account/transactions?accountId=12-345-678901&numItems=150. ' +
        'The site is actively blocking automated access.'
    );
    expect(text).not.toContain('678901');
    expect(text).toContain('Status: 429, URL: https://bank.example/current-account/transactions?');
    expect(text).toContain('actively blocking');
  });

  it.each([
    [
      'fetchGetWithinPage',
      'fetchGetWithinPage parse error: Unexpected end of JSON input\nSyntaxError: Unexpected end\n' +
        '    at JSON.parse (<anonymous>), url: https://bank.example/x?accountId=12-345-678901, ' +
        'result: {"rows":[{"name":"Corner Shop",\n"sum":-123450, status: 200',
    ],
    [
      'fetchPostWithinPage',
      'fetchPostWithinPage parse error: Unexpected end of JSON input, url: https://bank.example/x, ' +
        'data: {"card":"678901"}, extraHeaders: {"auth":"678901"}, result: {"name":"Corner Shop","sum":-123450',
    ],
  ])('leaves out what was sent and the answer: %s', (name, message) => {
    const text = sealedText(message);
    expect(text).not.toMatch(/Corner Shop|123450|678901/);
    expect(text).toContain(`${name} parse error: Unexpected end of JSON input`);
    expect(text).toContain('https://bank.example/x');
  });
});

describe("the home folder's path", () => {
  it('is written as ~ in a message and a stack, so a login value inside it shows no gap', () => {
    const home = homedir();
    registerSecretValues([basename(home).slice(0, 4)]);
    const error = new Error(`ENOENT: no such file, open '${home}/app/data/x.json'`);
    error.stack = `Error: ${error.message}\n    at read (file://${home}/app/src/x.ts:1:2)`;

    const sealed = sealRecord(
      record({
        msg: `timings → ${home}/app/x.json`,
        error: describeThrown(error, 'UNCAUGHT_ERROR'),
      })
    );

    expect(sealed.msg).toBe('timings → ~/app/x.json');
    expect(sealed.error?.message).toBe("ENOENT: no such file, open '~/app/data/x.json'");
    expect(sealed.error?.stack).toContain('at read (file://~/app/src/x.ts:1:2)');
  });

  it.each([
    ['the folder itself', 'cwd /Users/alex', '/Users/alex', 'cwd ~'],
    ["another person's folder", '/Users/alexandra/x', '/Users/alex', '/Users/alexandra/x'],
    [
      'a space, as a file address writes it',
      'file:///Users/al%20ex/x',
      '/Users/al ex',
      'file://~/x',
    ],
    ['a home that is the root', '/app/x', '/', '/app/x'],
    ['no home', '/app/x', '', '/app/x'],
  ])('%s', (_what, text, home, expected) => {
    expect(shortenHome(text, home)).toBe(expected);
  });
});

describe('describeThrown', () => {
  it("keeps the system's own code, the frames without the message, and at most three causes", () => {
    let error = new Error('root');
    for (const text of ['c4', 'c3', 'c2', 'c1']) error = new Error(text, { cause: error });
    const refused = Object.assign(new Error('fetch failed', { cause: error }), {
      code: 'ECONNREFUSED',
    });
    const described = describeThrown(refused, 'UNCAUGHT_ERROR');
    expect(described).toMatchObject({
      name: 'Error',
      message: 'fetch failed',
      errno: 'ECONNREFUSED',
    });
    expect(described.stack).toMatch(/^\s+at /);
    expect(described.stack).not.toContain('fetch failed');
    expect(described.causes?.map((c) => c.message)).toEqual(['c1', 'c2', 'c3']);
  });

  it.each([
    ['a string', 'boom', 'boom'],
    ['undefined', undefined, 'undefined'],
    ['an object, by its type only', { payee: 'Supermarket' }, '[object Object]'],
  ])('%s', (_name, thrown, message) => {
    expect(describeThrown(thrown, 'UNCAUGHT_ERROR')).toEqual({ code: 'UNCAUGHT_ERROR', message });
  });
});

describe('parseLogRecord', () => {
  it('reads back what sealRecord wrote', () => {
    const sealed = sealRecord(record({ traceId: TRACE, durationMs: 12 }));
    expect(parseLogRecord(JSON.stringify(sealed))).toEqual(sealed);
  });

  it('reads an event this build does not know: another build wrote it', () => {
    expect(parseLogRecord(JSON.stringify({ ...record(), event: 'later.event' }))).not.toBeNull();
  });

  it.each([
    ['a line cut short', '{"v":1,"ts":"2026-'],
    ['the old text log', '2026-11-28T10:00:00.000Z server info: hello'],
    ['a newer format', JSON.stringify({ ...record(), v: 2 })],
    ['no message', JSON.stringify({ ...record(), msg: undefined })],
    ['a time that is none', JSON.stringify({ ...record(), ts: 'soon' })],
    ['a time with a text in it', JSON.stringify({ ...record(), ts: 'Dec 22 2026 (Corner Shop)' })],
    ['an error that is none', JSON.stringify({ ...record(), error: 'x' })],
    ['an error with no code', JSON.stringify({ ...record(), error: { message: 'x' } })],
    ['causes that are no list', JSON.stringify({ ...record(), error: { ...ERROR, causes: 1 } })],
    ['a cause that is none', JSON.stringify({ ...record(), error: { ...ERROR, causes: [null] } })],
    [
      'an error name that is no text',
      JSON.stringify({ ...record(), error: { ...ERROR, name: {} } }),
    ],
    ['a stack that is no text', JSON.stringify({ ...record(), error: { ...ERROR, stack: 1 } })],
    ['attributes that are none', JSON.stringify({ ...record(), attrs: 'x' })],
    ['an id that is no text', JSON.stringify({ ...record(), traceId: 7101 })],
    ['null', 'null'],
    ['a list', '[]'],
  ])('is null for %s', (_name, line) => {
    expect(parseLogRecord(line)).toBeNull();
  });
});

describe('formatRecord', () => {
  it('names the event, the code, the attributes and the error', () => {
    const text = formatRecord(
      record({
        level: 'error',
        event: 'request.failed',
        jobId: JOB,
        msg: 'GET /review failed',
        attrs: { method: 'GET' },
        error: { code: 'REQUEST_UNHANDLED', name: 'TypeError', message: 'x is undefined' },
      })
    );
    expect(text).toBe(
      `2026-12-22T10:00:00.000Z server job=${JOB} error request.failed [REQUEST_UNHANDLED]: ` +
        'GET /review failed (method=GET): TypeError: x is undefined'
    );
  });

  it('adds the ids to look up next only when asked', () => {
    const r = record({ traceId: TRACE, sessionId: 's_7103', accountId: JOB });
    expect(formatRecord(r)).not.toContain('trace=');
    expect(formatRecord(r, { ids: true })).toContain(
      ` server trace=4bf92f35 session=s_7103 account=${JOB} info server.stopped: hello`
    );
  });

  it('says a message once when a code came without a caught value', () => {
    const text = formatRecord(
      record({ msg: 'gone', error: { code: 'LOG_RECORDS_LOST', message: 'gone' } })
    );
    expect(text).toMatch(/\[LOG_RECORDS_LOST\]: gone$/);
  });

  it('shows an attribute that is a list or an object as JSON, whatever keys it has', () => {
    const line = JSON.stringify({
      ...record(),
      attrs: { ids: ['a', 'b'], odd: { toString: 1, valueOf: 1 } },
    });
    const parsed = parseLogRecord(line);
    expect(parsed && formatRecord(parsed)).toContain(
      'hello (ids=["a","b"], odd={"toString":1,"valueOf":1})'
    );
  });

  it('shows a control character a tampered file holds, never obeys it', () => {
    expect(formatRecord(record({ msg: 'a\x1b[2Kb\u2028c' }))).toMatch(/a\\x1b\[2Kb\\u2028c$/);
  });
});
