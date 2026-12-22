// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { traceFromHeader } from '@sync/trace-context';
import { itemAt } from '@sync/test-support';
import { apiFetch, failureText, referenceOf, withReference } from './api-fetch';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(status = 200) {
  const stub = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(null, { status }))
  );
  vi.stubGlobal('fetch', stub);
  return stub;
}

const sentTrace = (stub: ReturnType<typeof stubFetch>, call = 0): string =>
  (itemAt(stub.mock.calls, call)[1]?.headers as Record<string, string>).traceparent ?? '';

describe('apiFetch', () => {
  it('sends a trace the server continues, a new one per call, and keeps the rest of the call', async () => {
    const stub = stubFetch();
    const response = await apiFetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    await apiFetch('/api/sync');

    const [url, init] = itemAt(stub.mock.calls, 0);
    expect(url).toBe('/api/sync');
    expect(init).toMatchObject({
      method: 'POST',
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    });
    const header = sentTrace(stub);
    expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(traceFromHeader(header).traceId).toBe(header.slice(3, 35));
    expect(referenceOf(response)).toBe(header.slice(3, 11));
    expect(sentTrace(stub, 1)).not.toBe(header);
  });

  it('rejects when fetch does', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(apiFetch('/api/sync')).rejects.toThrow('Failed to fetch');
  });
});

describe('failureText', () => {
  it("is the server's own words for a refusal", async () => {
    stubFetch(409);
    expect(failureText(await apiFetch('/x'), 'Already imported', 'Import failed')).toBe(
      'Already imported'
    );
  });

  it.each([
    [500, 'Failed to import', /^Failed to import, reference [0-9a-f]{8}$/],
    [500, 'Do not import again.', /^Do not import again\. Reference [0-9a-f]{8}\.$/],
    [500, undefined, /^Import failed: 500, reference [0-9a-f]{8}$/],
    [404, '', /^Import failed: 404, reference [0-9a-f]{8}$/],
  ])('names the reference for a %s answering %j', async (status, words, expected) => {
    stubFetch(status);
    expect(failureText(await apiFetch('/x'), words, 'Import failed')).toMatch(expected);
  });

  it('names none for an answer it did not fetch', () => {
    expect(withReference('Failed', new Response())).toBe('Failed');
  });
});
