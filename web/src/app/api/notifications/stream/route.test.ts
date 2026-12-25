// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { routeRequest } from '@/lib/test-support/route-request';
import {
  __resetNotificationSubscribersForTests,
  dispatchSyncNotifications,
  hasOpenTab,
} from '@/lib/notifications';
import type { JobState } from '@sync/sync-events';
import { GET } from './route';

describe('GET /api/notifications/stream', () => {
  beforeEach(() => {
    __resetNotificationSubscribersForTests();
  });

  afterEach(() => {
    __resetNotificationSubscribersForTests();
  });

  it('leaves no subscriber if the request already disconnected', async () => {
    const res = GET(routeRequest('/api/notifications/stream', { signal: AbortSignal.abort() }));
    expect(hasOpenTab()).toBe(false);
    expect(await res.text()).toBe('');
  });

  it('opens an SSE stream, tracks tab presence, and emits notification events', async () => {
    const controller = new AbortController();
    const res = GET(routeRequest('/api/notifications/stream', { signal: controller.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(hasOpenTab()).toBe(true);

    const reader = res.body?.getReader();
    if (!reader) throw new Error('expected SSE response body');
    const decoder = new TextDecoder();

    // First chunk is the initial connected comment.
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(': connected');

    // Trigger a notification transition.
    const prev: JobState = {
      jobId: 'j-stream',
      status: 'running',
      accounts: [{ accountId: 'a1', provider: 'hapoalim', phase: 'queued', fetched: 0 }],
    };
    const next: JobState = {
      jobId: 'j-stream',
      status: 'done',
      accounts: [{ accountId: 'a1', provider: 'hapoalim', phase: 'done', fetched: 4, pending: 2 }],
    };
    dispatchSyncNotifications(prev, next);

    const second = await reader.read();
    const text = decoder.decode(second.value);
    expect(text).toContain('event: notification');
    expect(text).toContain('2 transactions waiting to review (Bank Hapoalim).');

    await reader.cancel();
    expect(hasOpenTab()).toBe(false);
  });
});
