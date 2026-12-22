// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __resetReportSlotsForTests, MAX_REPORTS_PER_MINUTE } from '@/lib/client-error-limit';
import { MAX_REPORT_BYTES } from '@/lib/client-error-report';
import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { POST } from './route';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const FRAME = '/_next/static/chunks/app/review/page-1a2b.js:1:2345';
const REPORT = { kind: 'render', name: 'TypeError', page: '/review', frames: [FRAME, FRAME] };

const log = logCapture();
beforeEach(async () => {
  __resetReportSlotsForTests();
  await log.start();
});
afterEach(async () => {
  vi.useRealTimers();
  await log.stop();
});

function send(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const text = JSON.stringify(body);
  return POST(
    routeRequest('/api/client-errors', {
      method: 'POST',
      body: text,
      headers: { 'content-length': String(text.length), ...headers },
    })
  );
}

it('writes the error with its places, under the trace the page can show', async () => {
  const response = await send(REPORT, { traceparent: `00-${TRACE}-00f067aa0ba902b7-01` });
  expect(response.status).toBe(204);
  expect(await log.records()).toContainEqual(
    expect.objectContaining({
      level: 'error',
      event: 'browser.error',
      traceId: TRACE,
      msg: '[browser] TypeError on /review (render)',
      attrs: { kind: 'render', name: 'TypeError', page: '/review', frames: `${FRAME}\n${FRAME}` },
    })
  );
});

it('a message sent anyway reaches neither the log nor the answer', async () => {
  const secret = 'Supermarket 7101 paid 1234.50';
  await send({ ...REPORT, message: secret, stack: secret });
  const refused = await send({ ...REPORT, name: secret });
  expect(refused.status).toBe(400);
  expect(await refused.text()).not.toContain('Supermarket');
  expect(await log.text()).not.toContain('Supermarket');
});

it.each([
  ['a body over the limit', { 'content-length': String(MAX_REPORT_BYTES + 1) }],
  ['a body of unknown size', { 'content-length': 'many' }],
])('refuses %s', async (_name, headers) => {
  expect((await send(REPORT, headers)).status).toBe(413);
  expect((await log.records()).map((r) => r.event)).toEqual(['route.refused']);
});

it('a body that is no report takes none of the minute', async () => {
  for (let i = 0; i < MAX_REPORTS_PER_MINUTE; i++) {
    expect((await send({ ...REPORT, kind: 'x' })).status).toBe(400);
    expect((await send(REPORT, { 'content-length': '999999' })).status).toBe(413);
  }
  expect((await send(REPORT)).status).toBe(204);
});

it('takes a limited number a minute, then again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (let i = 0; i < MAX_REPORTS_PER_MINUTE; i++) expect((await send(REPORT)).status).toBe(204);
  expect((await send(REPORT)).status).toBe(429);
  vi.advanceTimersByTime(60_000);
  expect((await send(REPORT)).status).toBe(204);
});
