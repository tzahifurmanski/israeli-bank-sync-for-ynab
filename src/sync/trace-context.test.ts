import { describe, expect, it } from '@jest/globals';
import {
  childOf,
  currentTrace,
  formatTraceparent,
  newTrace,
  runWithTrace,
  traceFromHeader,
} from './trace-context.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

describe('trace ids', () => {
  it('are W3C shaped and new each time', () => {
    const [a, b] = [newTrace(), newTrace()];
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(a.traceId).not.toBe(b.traceId);
  });

  it('a child keeps the trace and names its parent', () => {
    const parent = newTrace();
    const child = childOf(parent);
    expect(child).toMatchObject({ traceId: parent.traceId, parentSpanId: parent.spanId });
    expect(child.spanId).not.toBe(parent.spanId);
  });
});

describe('traceFromHeader', () => {
  it('continues the caller it is given, as a child span', () => {
    const context = traceFromHeader(formatTraceparent({ traceId: TRACE, spanId: SPAN }));
    expect(context).toMatchObject({ traceId: TRACE, parentSpanId: SPAN });
  });

  it.each([
    ['nothing', null],
    ['text', 'hello'],
    ['another version', `01-${TRACE}-${SPAN}-01`],
    ['an all-zero trace', `00-${'0'.repeat(32)}-${SPAN}-01`],
    ['an all-zero span', `00-${TRACE}-${'0'.repeat(16)}-01`],
    ['upper case', `00-${TRACE.toUpperCase()}-${SPAN}-01`],
    ['a trailing line', `00-${TRACE}-${SPAN}-01\nforged`],
  ])('starts a new trace for %s, keeping nothing of it', (_name, header) => {
    const context = traceFromHeader(header);
    expect(context.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(context.traceId).not.toBe(TRACE);
    expect(context).not.toHaveProperty('parentSpanId');
  });
});

describe('runWithTrace', () => {
  it('holds across awaits and timers, and keeps two operations apart', async () => {
    const seen = async (): Promise<string | undefined> => {
      await new Promise((r) => setTimeout(r, 5));
      return currentTrace()?.traceId;
    };
    const [a, b] = [newTrace(), newTrace()];
    const got = await Promise.all([runWithTrace(a, seen), runWithTrace(b, seen), seen()]);
    expect(got).toEqual([a.traceId, b.traceId, undefined]);
  });
});
