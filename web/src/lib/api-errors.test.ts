import { describe, it, expect, vi, afterEach } from 'vitest';
import { clearRegisteredSecretValues, registerSecretValues } from '@sync/redact';
import {
  ApiError,
  describeError,
  errorResponse,
  parseJsonBody,
  parseJsonObjectBody,
} from './api-errors';
import { itemAt } from '@sync/test-support';
import { observeRoute } from './observed-route';
import { routeRequest } from './test-support/route-request';

/** `errorResponse` as a route answers with it: the wrapper every handler runs in logs the cause. */
const answered = (error: unknown, fallback: string): Response =>
  observeRoute(routeRequest('/api/x'), 'GET /api/x', () => errorResponse(error, fallback));

describe('parseJsonBody', () => {
  it('resolves with the parsed value for a valid JSON body', async () => {
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    await expect(parseJsonBody(request)).resolves.toEqual({ a: 1 });
  });

  it('rejects with an ApiError(400, "Invalid JSON body") for a malformed body', async () => {
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    const err = await parseJsonBody(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toBe('Invalid JSON body');
  });
});

describe('parseJsonObjectBody', () => {
  const post = (body: string): Request =>
    new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

  it('resolves with the object for a JSON object body', async () => {
    await expect(parseJsonObjectBody(post('{"a":1}'))).resolves.toEqual({ a: 1 });
  });

  it('rejects malformed JSON with ApiError(400, "Invalid JSON body")', async () => {
    const err = await parseJsonObjectBody(post('{nope')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toBe('Invalid JSON body');
  });

  it.each([['null'], ['[]'], ['"s"'], ['3']])(
    'rejects a non-object JSON body (%s) with a fixed 400, not a later TypeError',
    async (raw) => {
      const err = await parseJsonObjectBody(post(raw)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).message).toBe('Request body must be a JSON object');
    }
  );
});

describe('errorResponse', () => {
  afterEach(() => {
    clearRegisteredSecretValues();
  });

  it('logs the error with a registered secret masked — message and stack — and keeps the stack', () => {
    registerSecretValues(['hunter2-secret-value']);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('upstream said hunter2-secret-value is wrong');

    answered(error, 'Failed to import transactions');

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = itemAt(spy.mock.calls, 0)
      .map((a) => String(a))
      .join(' ');
    expect(logged).not.toContain('hunter2-secret-value');
    expect(logged).toContain('[redacted]');
    expect(logged).toContain('Failed to import transactions');
    // the stack frames stay — it is the only diagnostic
    expect(logged).toContain('api-errors.test.ts');
    spy.mockRestore();
  });

  it('masks a secret in a non-Error throw too', () => {
    registerSecretValues(['hunter2-secret-value']);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    answered('boom hunter2-secret-value', 'Failed');

    const logged = itemAt(spy.mock.calls, 0)
      .map((a) => String(a))
      .join(' ');
    expect(logged).not.toContain('hunter2-secret-value');
    spy.mockRestore();
  });

  it('maps an ApiError to its status, message and extra body', async () => {
    const res = errorResponse(new ApiError(409, 'Already imported', { jobId: 'j1' }), 'fallback');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Already imported', jobId: 'j1' });
  });

  it('the message always wins over a body key of the same name — spread order is deliberate', async () => {
    const res = errorResponse(new ApiError(409, 'Real message', { error: 'shadow' }), 'fallback');
    expect(await res.json()).toEqual({ error: 'Real message' });
  });

  it('maps ENOENT to a 404 with the caller-supplied message — and never the path', async () => {
    const res = errorResponse(new Error("ENOENT: no such file '/secret/path'"), 'fallback', {
      notFound: 'Session not found',
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session not found' });
  });

  it('treats ENOENT as an ordinary failure when no notFound message is configured — a spawn ENOENT is not a missing session', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = answered(new Error('spawn tsx ENOENT'), 'Failed to start sync');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to start sync' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('logs and returns the generic fallback for anything else — never the raw message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = answered(new Error('token=hunter22'), 'Failed to import transactions');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to import transactions' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('describeError', () => {
  it('returns the message of an Error, redacted', () => {
    expect(describeError(new Error('YNAB API error (401): token=hunter22'))).toBe(
      'YNAB API error (401): token=[redacted]'
    );
  });

  it('stringifies a non-Error throw, redacted', () => {
    expect(describeError('op://YNAB-Automation/x/password rejected')).toBe(
      'op://[redacted] rejected'
    );
  });
});
