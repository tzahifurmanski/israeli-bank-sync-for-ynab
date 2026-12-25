// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import type { SyncNotification } from '@sync/notifications';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: nav.push }) }));

import { SyncNotifications, NOTIFICATION_PERMISSION_EVENT } from './sync-notifications';
import { useJourneyStore } from '@/stores/journey-store';

interface FakeEventSource {
  url: string;
  addEventListener: (type: string, cb: (event: MessageEvent) => void) => void;
  close: ReturnType<typeof vi.fn>;
  emit: (type: string, data: unknown) => void;
}

function installFakeEventSource(): { current: FakeEventSource | null } {
  const holder: { current: FakeEventSource | null } = { current: null };
  class MockEventSource {
    url: string;
    private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
    close = vi.fn();
    constructor(url: string) {
      this.url = url;
      holder.current = this;
    }
    addEventListener(type: string, cb: (event: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      const event = new MessageEvent(type, { data: JSON.stringify(data) });
      for (const cb of this.listeners.get(type) ?? []) cb(event);
    }
  }
  vi.stubGlobal('EventSource', MockEventSource);
  return holder;
}

describe('SyncNotifications', () => {
  beforeEach(() => {
    nav.push.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('does not open an SSE stream when permission is not granted, and connects once granted', () => {
    const es = installFakeEventSource();
    const ctor = vi.fn();
    class MockNotification {
      static permission: NotificationPermission = 'default';
      constructor(title: string, options?: NotificationOptions) {
        ctor(title, options);
      }
    }
    vi.stubGlobal('Notification', MockNotification);

    render(<SyncNotifications />);
    expect(es.current).toBeNull();
    expect(ctor).not.toHaveBeenCalled();

    MockNotification.permission = 'granted';
    act(() => {
      window.dispatchEvent(new Event(NOTIFICATION_PERMISSION_EVENT));
    });
    expect(es.current?.url).toBe('/api/notifications/stream');
  });

  it('coordinates a single SSE stream across tabs using Web Locks when available', () => {
    const es = installFakeEventSource();
    class MockNotification {
      static permission: NotificationPermission = 'granted';
    }
    vi.stubGlobal('Notification', MockNotification);

    const request = vi.fn<(...args: unknown[]) => Promise<void>>(
      () =>
        // Simulate another tab holding the lock: callback is not invoked yet.
        new Promise<void>(() => {})
    );
    vi.stubGlobal('navigator', { locks: { request } });

    render(<SyncNotifications />);
    expect(request).toHaveBeenCalledTimes(1);
    const [lockName, lockOpts, lockCb] = request.mock.calls[0] as [
      string,
      { signal?: AbortSignal },
      unknown,
    ];
    expect(lockName).toBe('israeli-bank-sync-notifications-stream');
    expect(lockOpts.signal).toBeInstanceOf(AbortSignal);
    expect(typeof lockCb).toBe('function');
    expect(es.current).toBeNull();
  });

  it('AC-3: opens /review or /sync when the notification is clicked', () => {
    const es = installFakeEventSource();
    const focusSpy = vi.fn();
    vi.stubGlobal('focus', focusSpy);

    const instances: Array<{
      title: string;
      options: NotificationOptions | undefined;
      onclick: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class MockNotification {
      static permission: NotificationPermission = 'granted';
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        instances.push({
          title,
          options,
          onclick: null,
          close: this.close,
        });
        const idx = instances.length - 1;
        return new Proxy(this, {
          set(target, prop, value) {
            if (prop === 'onclick' && instances[idx]) {
              instances[idx].onclick = value as (() => void) | null;
            }
            (target as Record<string | symbol, unknown>)[prop] = value;
            return true;
          },
        });
      }
    }
    vi.stubGlobal('Notification', MockNotification);

    const { unmount } = render(<SyncNotifications />);

    const reviewNote: SyncNotification = {
      id: 'j1:review',
      kind: 'review-waiting',
      title: 'Sync finished',
      body: '3 transactions waiting to review (Bank Hapoalim).',
      href: '/review?accounts=a1',
    };
    for (const href of ['https://example.org', '//example.org', '/review/../import', '/syncing']) {
      es.current?.emit('notification', { ...reviewNote, href });
    }
    expect(instances).toHaveLength(0);
    es.current?.emit('notification', reviewNote);

    const failedNote: SyncNotification = {
      id: 'j1:failed',
      kind: 'sync-failed',
      title: 'Sync failed',
      body: '1 account failed (Max).',
      href: '/sync',
    };
    es.current?.emit('notification', failedNote);

    const signInNote: SyncNotification = {
      id: 'j1:sign-in:a1',
      kind: 'sign-in-waiting',
      title: 'Sign-in waiting',
      body: 'Isracard is waiting for you in the browser window.',
      href: '/sync',
    };
    es.current?.emit('notification', signInNote);

    expect(instances).toHaveLength(3);
    expect(instances[0]?.title).toBe('Sync finished');
    expect(instances[0]?.options).toEqual({
      body: '3 transactions waiting to review (Bank Hapoalim).',
      tag: 'j1:review',
    });

    instances[0]?.onclick?.();
    expect(nav.push).toHaveBeenCalledWith('/review?accounts=a1');
    expect(instances[0]?.close).toHaveBeenCalled();

    instances[1]?.onclick?.();
    expect(nav.push).toHaveBeenCalledWith('/sync');

    instances[2]?.onclick?.();
    expect(nav.push).toHaveBeenCalledWith('/sync');

    expect(focusSpy).toHaveBeenCalledTimes(3);

    unmount();
    expect(es.current?.close).toHaveBeenCalled();
  });

  it('closes the stream if permission changes before the browser returns its status', async () => {
    const es = installFakeEventSource();
    const browser = { permission: 'granted' };
    vi.stubGlobal('Notification', browser);
    const status = new EventTarget();
    vi.stubGlobal('navigator', { permissions: { query: async () => status } });

    render(<SyncNotifications />);
    expect(es.current).toBeTruthy();
    browser.permission = 'denied';
    await act(async () => {
      await Promise.resolve();
    });
    expect(es.current?.close).toHaveBeenCalledOnce();
  });

  it('synchronizes permission across tabs and takes over the stream when the granting tab closes', async () => {
    const opened: FakeEventSource[] = [];
    class MultiMockEventSource {
      url: string;
      private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        opened.push(this);
      }
      addEventListener(type: string, cb: (event: MessageEvent) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      emit(type: string, data: unknown) {
        const event = new MessageEvent(type, { data: JSON.stringify(data) });
        for (const cb of this.listeners.get(type) ?? []) cb(event);
      }
    }
    vi.stubGlobal('EventSource', MultiMockEventSource);

    // Simple in-memory Web Locks + BroadcastChannel fakes shared by the two mounted clients.
    let held = false;
    const waiters: Array<() => void> = [];
    const request = vi.fn(
      (_name: string, opts: { signal?: AbortSignal }, cb: () => Promise<void>) => {
        const acquire = () => {
          if (opts.signal?.aborted) return Promise.resolve();
          held = true;
          return Promise.resolve(cb()).finally(() => {
            held = false;
            const next = waiters.shift();
            next?.();
          });
        };
        if (!held) return acquire();
        return new Promise<void>((resolve) => {
          waiters.push(() => {
            void acquire().then(resolve);
          });
        });
      }
    );
    vi.stubGlobal('navigator', { locks: { request } });

    const channels = new Set<FakeBroadcastChannel>();
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      private listeners = new Set<(ev: MessageEvent) => void>();
      constructor(public name: string) {
        channels.add(this);
      }
      addEventListener(_type: string, cb: (ev: MessageEvent) => void) {
        this.listeners.add(cb);
      }
      removeEventListener(_type: string, cb: (ev: MessageEvent) => void) {
        this.listeners.delete(cb);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch === this) continue;
          const ev = new MessageEvent('message', { data });
          ch.onmessage?.(ev);
          for (const cb of ch.listeners) cb(ev);
        }
      }
      close() {
        channels.delete(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    class MockNotification {
      static permission: NotificationPermission = 'default';
    }
    vi.stubGlobal('Notification', MockNotification);

    const tab1 = render(<SyncNotifications />);
    const tab2 = render(<SyncNotifications />);
    expect(opened).toHaveLength(0);

    // Tab 1 grants permission; both tabs learn of it, Tab 1 holds the lock, Tab 2 queues.
    MockNotification.permission = 'granted';
    await act(async () => {
      window.dispatchEvent(new Event(NOTIFICATION_PERMISSION_EVENT));
      await Promise.resolve();
    });
    expect(opened).toHaveLength(1);

    // Tab 1 closes: its stream closes, its lock is released, and Tab 2 takes over the stream.
    await act(async () => {
      tab1.unmount();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(opened[0]?.close).toHaveBeenCalledTimes(1);
    expect(opened).toHaveLength(2);

    // Permission is revoked in browser settings and Tab 2 regains focus: stream closes.
    MockNotification.permission = 'denied';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(opened[1]?.close).toHaveBeenCalledTimes(1);

    tab2.unmount();
  });

  it('does not navigate away to /review when a sync is actively running', () => {
    const es = installFakeEventSource();
    const focusSpy = vi.fn();
    vi.stubGlobal('focus', focusSpy);
    const open = vi.fn();
    vi.stubGlobal('open', open);
    useJourneyStore.getState().setSyncRunning(true);

    const instances: Array<{
      onclick: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class MockNotification {
      static permission: NotificationPermission = 'granted';
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        instances.push({ onclick: null, close: this.close });
        const idx = instances.length - 1;
        return new Proxy(this, {
          set(target, prop, value) {
            if (prop === 'onclick' && instances[idx]) {
              instances[idx].onclick = value as (() => void) | null;
            }
            (target as Record<string | symbol, unknown>)[prop] = value;
            return true;
          },
        });
      }
    }
    vi.stubGlobal('Notification', MockNotification);

    render(<SyncNotifications />);

    es.current?.emit('notification', {
      id: 'j-old:review',
      kind: 'review-waiting',
      title: 'Sync finished',
      body: '2 transactions waiting to review (Max).',
      href: '/review?accounts=a1',
    } satisfies SyncNotification);

    es.current?.emit('notification', {
      id: 'j-cur:sign-in:a2',
      kind: 'sign-in-waiting',
      title: 'Sign-in waiting',
      body: 'Bank Hapoalim is waiting for you in the browser window.',
      href: '/sync?job=j-cur',
    } satisfies SyncNotification);

    instances[0]?.onclick?.();
    expect(nav.push).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith('/review?accounts=a1', '_blank', 'noopener');
    expect(instances[0]?.close).toHaveBeenCalled();

    instances[1]?.onclick?.();
    expect(nav.push).toHaveBeenCalledWith('/sync?job=j-cur');
    useJourneyStore.getState().setSyncRunning(false);
  });
});
