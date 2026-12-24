// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { SyncNotification } from '@sync/notifications';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: nav.push }) }));

import { SyncNotifications } from './sync-notifications';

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

  it('does not post a browser notification when permission is not granted', () => {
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
    expect(es.current?.url).toBe('/api/notifications/stream');

    const payload: SyncNotification = {
      id: 'j1:review',
      kind: 'review-waiting',
      title: 'Sync finished',
      body: '2 transactions waiting to review (Max).',
      href: '/review?accounts=a1',
    };
    es.current?.emit('notification', payload);

    expect(ctor).not.toHaveBeenCalled();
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
});
