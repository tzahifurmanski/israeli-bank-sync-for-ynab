import { describe, expect, it } from '@jest/globals';
import { ERROR_CODES, isErrorCode } from './error-codes.js';
import { eventInfo, LOG_EVENTS, type EventInfo } from './log-events.js';

const events: [string, EventInfo][] = Object.entries(LOG_EVENTS);

/** Bank and budget content (DECISIONS #125): an attribute named like one is one. */
const CONTENT = /payee|memo|descri|amount|balance|milli|merchant|category|password|token|secret/i;

describe('the event catalogue', () => {
  it.each(events)('%s is well formed and declares no bank or budget content', (name, info) => {
    expect(name).toMatch(/^[a-z]+\.[a-z_]+$/);
    expect(info.meaning).toMatch(/\.$/);
    for (const attr of Object.keys(info.attrs)) expect(attr).not.toMatch(CONTENT);
  });

  it.each(['payeeName', 'memo', 'bankDescription', 'amountMilli', 'clearedBalance'])(
    'would refuse an attribute called %s',
    (attr) => {
      expect(attr).toMatch(CONTENT);
    }
  );

  it('answers for the names it holds and for no other, a built-in property included', () => {
    expect(eventInfo('server.started')?.level).toBe('info');
    expect(eventInfo('no.such')).toBeUndefined();
    expect(eventInfo('toString')).toBeUndefined();
  });
});

describe('the error-code catalogue', () => {
  it.each(Object.entries(ERROR_CODES))('%s says what, why and what to check', (code, info) => {
    expect(code).toMatch(/^[A-Z]+(_[A-Z0-9]+)*$/);
    for (const text of [info.meaning, info.likelyCause, info.check]) expect(text).toMatch(/\.$/);
  });

  it('knows its own codes only', () => {
    expect(isErrorCode('UNCAUGHT_ERROR')).toBe(true);
    for (const other of ['NOPE', 'toString', 7, undefined]) expect(isErrorCode(other)).toBe(false);
  });
});
