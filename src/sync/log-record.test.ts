import { afterEach, describe, expect, it } from '@jest/globals';
import {
  describeThrown,
  formatRecord,
  isMachineId,
  parseLogRecord,
  sealRecord,
  type LogRecord,
} from './log-record.js';
import { clearRegisteredSecretValues, registerSecretValues } from './redact.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const JOB = '3f2b0c1e-0000-4000-8000-000000007101';

const record = (over: Partial<LogRecord> = {}): LogRecord => ({
  v: 1,
  ts: '2026-12-22T10:00:00.000Z',
  level: 'info',
  event: 'log.message',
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

  it('is stable: sealing a sealed record changes nothing', () => {
    registerSecretValues(['hunter22']);
    const once = sealRecord(record({ msg: `a\x1b[2K password=hunter22 ${'x'.repeat(20_000)}` }));
    // The cut note itself may be cut again; everything before it is the same.
    expect(sealRecord(once).msg.slice(0, 16_000)).toBe(once.msg.slice(0, 16_000));
    const short = sealRecord(record({ msg: 'a\x1b[2K password=hunter22' }));
    expect(sealRecord(short)).toEqual(short);
  });
});

describe('describeThrown', () => {
  it("keeps the system's own code, the frames without the message, and at most three causes", () => {
    let error = new Error('root');
    for (const text of ['c4', 'c3', 'c2', 'c1']) error = new Error(text, { cause: error });
    const refused = Object.assign(new Error('fetch failed', { cause: error }), {
      code: 'ECONNREFUSED',
    });
    const described = describeThrown(refused, 'UNCODED');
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
    expect(describeThrown(thrown, 'UNCODED')).toEqual({ code: 'UNCODED', message });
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
    ['an error that is none', JSON.stringify({ ...record(), error: 'x' })],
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
      ` server trace=4bf92f35 session=s_7103 account=${JOB} info: hello`
    );
  });

  it('says a message once when a code came without a caught value', () => {
    const text = formatRecord(
      record({ msg: 'gone', error: { code: 'LOG_RECORDS_LOST', message: 'gone' } })
    );
    expect(text).toMatch(/\[LOG_RECORDS_LOST\]: gone$/);
  });

  it('shows a control character a tampered file holds, never obeys it', () => {
    expect(formatRecord(record({ msg: 'a\x1b[2Kb\u2028c' }))).toMatch(/a\\x1b\[2Kb\\u2028c$/);
  });
});
