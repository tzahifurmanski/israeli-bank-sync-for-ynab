// @vitest-environment node
/**
 * The wrapper every API route runs in (DECISIONS #170): what it writes to the log and when, and
 * the trace it opens. The records are read from a real log file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { currentTrace } from '@sync/trace-context';
import { ApiError, errorResponse } from './api-errors';
import { observeRoute, TRACE_ID_HEADER } from './observed-route';
import { logCapture } from './test-support/log-capture';
import { routeRequest } from './test-support/route-request';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';
const ACCOUNT = '3f2b0c1e-0000-4000-8000-000000007101';

const log = logCapture();
beforeEach(() => log.start());
afterEach(() => log.stop());

const ok = () => NextResponse.json({ fine: true });

describe('what is recorded', () => {
  it('a write that worked: its route, status, duration and the ids in its address', async () => {
    const request = routeRequest('/api/sessions/s_7101/import?job=x', { method: 'POST' });
    await observeRoute(request, 'POST /api/sessions/[id]/import', () => Promise.resolve(ok()));
    const [record] = await log.records();
    expect(record).toMatchObject({
      level: 'info',
      event: 'route.completed',
      sessionId: 's_7101',
      attrs: { method: 'POST', route: '/api/sessions/[id]/import', status: 200 },
    });
    expect(record?.durationMs).toBeGreaterThanOrEqual(0);
    expect(record?.error).toBeUndefined();
  });

  it('nothing for a read that worked, so a poll every second leaves no line', async () => {
    observeRoute(routeRequest('/api/sync/status?job=j1'), 'GET /api/sync/status', ok);
    expect(await log.records()).toEqual([]);
  });

  it('a refusal, a read included: a warning with its code, its text and its reason', async () => {
    const request = routeRequest(`/api/reconcile/${ACCOUNT}`, { method: 'POST' });
    observeRoute(request, 'POST /api/reconcile/[accountId]', () =>
      errorResponse(new ApiError(409, 'Check it first.', { reason: 'noCheck' }), 'Failed')
    );
    observeRoute(routeRequest('/api/sync/status?job=j1'), 'GET /api/sync/status', () =>
      errorResponse(new ApiError(404, 'job not found'), 'Failed')
    );
    const [first, second] = await log.records();
    expect(first).toMatchObject({
      level: 'warn',
      event: 'route.refused',
      accountId: ACCOUNT,
      error: { code: 'REQUEST_CONFLICT', message: 'Check it first.' },
      attrs: { status: 409, reason: 'noCheck' },
    });
    expect(first?.error?.stack).toBeUndefined(); // a refusal on purpose has no use for one
    expect(second).toMatchObject({
      event: 'route.refused',
      jobId: 'j1',
      error: { code: 'REQUEST_NOT_FOUND', message: 'job not found' },
    });
  });

  it('a refused start names the job that is in the way', async () => {
    observeRoute(routeRequest('/api/sync', { method: 'POST' }), 'POST /api/sync', () =>
      errorResponse(new ApiError(409, 'A sync is already running', { jobId: 'j7' }), 'Failed')
    );
    expect(await log.records()).toMatchObject([{ event: 'route.refused', jobId: 'j7' }]);
  });

  it('a failure: an error with the cause and its stack, which the answer never shows', async () => {
    const response = observeRoute(routeRequest('/api/dashboard'), 'GET /api/dashboard', () =>
      errorResponse(new Error('EACCES: /private/x'), 'Failed to build dashboard')
    );
    expect(await response.json()).toEqual({ error: 'Failed to build dashboard' });
    const [record] = await log.records();
    expect(record).toMatchObject({
      level: 'error',
      event: 'route.failed',
      error: { code: 'REQUEST_FAILED', message: 'EACCES: /private/x' },
      attrs: { status: 500 },
    });
    expect(record?.msg).toContain('Failed to build dashboard');
    expect(record?.error?.stack).toContain('observed-route.test.ts');
  });

  it.each([
    [
      'at once',
      () => {
        throw new Error('boom');
      },
    ],
    ['later', () => Promise.reject(new Error('boom'))],
  ])('a handler that throws %s is a 500 with a record, never an unlogged one', async (_n, run) => {
    const response = await observeRoute(
      routeRequest('/api/sync', { method: 'POST' }),
      'POST /api/sync',
      run as () => Promise<Response>
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'The request failed unexpectedly' });
    expect((await log.records())[0]).toMatchObject({
      event: 'route.failed',
      error: { code: 'REQUEST_FAILED', message: 'boom' },
    });
  });

  it('an error answer no helper made is still recorded', async () => {
    observeRoute(routeRequest('/api/sync', { method: 'POST' }), 'POST /api/sync', () =>
      NextResponse.json({ error: 'x' }, { status: 503 })
    );
    expect((await log.records())[0]).toMatchObject({
      event: 'route.failed',
      error: { code: 'REQUEST_FAILED' },
      attrs: { status: 503 },
    });
  });

  it("the log's own text of a refusal, when the person's text names budget content", async () => {
    const error = new ApiError(400, 'Income: Bonus is income only', {}, { logAs: 'income only' });
    const response = observeRoute(
      routeRequest('/api/sync', { method: 'POST' }),
      'POST /api/sync',
      () => errorResponse(error, 'Failed')
    );
    expect(await response.json()).toEqual({ error: 'Income: Bonus is income only' });
    expect((await log.records())[0]?.error?.message).toBe('income only');
    expect(await log.text()).not.toContain('Bonus');
  });

  it('no id that is not shaped like one', async () => {
    const request = routeRequest(`/api/sessions/${'a'.repeat(200)}/close?x=1`, { method: 'POST' });
    observeRoute(request, 'POST /api/sessions/[id]/close', ok);
    expect((await log.records())[0]?.sessionId).toBeUndefined();
  });
});

describe('the trace', () => {
  it('continues the one the page sent, and names it in the answer', async () => {
    const request = routeRequest('/api/sync', {
      method: 'POST',
      headers: { traceparent: `00-${TRACE}-${SPAN}-01` },
    });
    let inside: string | undefined;
    const response = await observeRoute(request, 'POST /api/sync', async () => {
      await Promise.resolve();
      inside = currentTrace()?.traceId;
      return ok();
    });
    expect(inside).toBe(TRACE);
    expect(response.headers.get(TRACE_ID_HEADER)).toBe(TRACE);
    expect((await log.records())[0]).toMatchObject({ traceId: TRACE, parentSpanId: SPAN });
    expect(currentTrace()).toBeUndefined();
  });

  it('is a new one when the header is missing or malformed', () => {
    const request = routeRequest('/api/sync', {
      headers: { traceparent: 'evil\u0001'.slice(0, 4) },
    });
    const response = observeRoute(request, 'GET /api/sync', ok);
    expect(response.headers.get(TRACE_ID_HEADER)).toMatch(/^[0-9a-f]{32}$/);
  });
});

it('answers at once for a handler that does', () => {
  vi.spyOn(console, 'error');
  expect(observeRoute(routeRequest('/api/x'), 'GET /api/x', ok)).toBeInstanceOf(Response);
});
