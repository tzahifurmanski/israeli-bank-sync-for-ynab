'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { SyncNotification } from '@sync/notifications';

export const NOTIFICATION_PERMISSION_EVENT = 'israeli-bank-sync:notification-permission-changed';
export const NOTIFICATION_PERMISSION_CHANNEL = 'israeli-bank-sync-notifications';
const STREAM_LOCK_NAME = 'israeli-bank-sync-notifications-stream';

function parseNotification(raw: string): SyncNotification | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null; // silent-ok: malformed SSE payload is ignored
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.title !== 'string' ||
    typeof candidate.body !== 'string' ||
    typeof candidate.href !== 'string' ||
    !/^\/(review|sync)(?:\?|$)/.test(candidate.href)
  ) {
    return null;
  }
  return candidate as unknown as SyncNotification;
}

function browserPermission() {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function useNotificationPermission() {
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(
    'unsupported'
  );

  useEffect(() => {
    const syncPermission = () => setPermission(browserPermission());
    syncPermission();
    window.addEventListener(NOTIFICATION_PERMISSION_EVENT, syncPermission);
    window.addEventListener('focus', syncPermission);
    document.addEventListener('visibilitychange', syncPermission);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(NOTIFICATION_PERMISSION_CHANNEL);
      channel.addEventListener('message', syncPermission);
    }

    let permStatus: PermissionStatus | null = null;
    let active = true;
    if (typeof navigator !== 'undefined' && typeof navigator.permissions?.query === 'function') {
      void navigator.permissions
        .query({ name: 'notifications' })
        .then((status) => {
          if (!active) return;
          permStatus = status;
          syncPermission();
          status.addEventListener('change', syncPermission);
        })
        .catch(() => {
          /* silent-ok: Permissions API may not support 'notifications' in all browsers */
        });
    }

    return () => {
      active = false;
      window.removeEventListener(NOTIFICATION_PERMISSION_EVENT, syncPermission);
      window.removeEventListener('focus', syncPermission);
      document.removeEventListener('visibilitychange', syncPermission);
      if (channel) {
        channel.removeEventListener('message', syncPermission);
        channel.close();
      }
      permStatus?.removeEventListener('change', syncPermission);
    };
  }, []);

  return permission;
}

/**
 * Share one stream across tabs via Web Locks. Only a tab with permission
 * should hold a connection and suppress macOS notifications.
 */
export function SyncNotifications() {
  const router = useRouter();
  const permission = useNotificationPermission();

  useEffect(() => {
    if (permission !== 'granted' || typeof EventSource === 'undefined') return;

    const openStream = () => {
      const source = new EventSource('/api/notifications/stream');
      const onNotification = (event: Event) => {
        if (browserPermission() !== 'granted') return;
        const data = (event as MessageEvent<unknown>).data;
        if (typeof data !== 'string') return;
        const item = parseNotification(data);
        if (!item) return;

        // `renotify` (not in TypeScript's DOM types): a second alert under one tag, such as another
        // sign-in of the same account, alerts again instead of silently replacing the first.
        const options: NotificationOptions & { renotify: boolean } = {
          body: item.body,
          tag: item.id,
          renotify: true,
        };
        const note = new Notification(item.title, options);
        note.onclick = () => {
          window.focus();
          router.push(item.href); // leaving /sync never cancels its job (DECISIONS #1089)
          note.close();
        };
      };
      source.addEventListener('notification', onNotification);
      return () => {
        source.close();
      };
    };

    if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
      const controller = new AbortController();
      void navigator.locks
        .request(STREAM_LOCK_NAME, { signal: controller.signal }, () => {
          if (controller.signal.aborted) return;
          return new Promise<void>((resolve) => {
            const close = openStream();
            controller.signal.addEventListener(
              'abort',
              () => {
                close();
                resolve();
              },
              { once: true }
            );
          });
        })
        .catch(() => {
          /* silent-ok: AbortError when tab closes or permission changes */
        });
      return () => {
        controller.abort();
      };
    }

    return openStream();
  }, [permission, router]);

  return null;
}
