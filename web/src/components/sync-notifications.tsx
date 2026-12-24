'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { SyncNotification } from '@sync/notifications';

export const NOTIFICATION_PERMISSION_EVENT = 'ynab-sync:notification-permission-changed';
const STREAM_LOCK_NAME = 'ynab-sync-notifications-stream';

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
    typeof candidate.href !== 'string'
  ) {
    return null;
  }
  return candidate as unknown as SyncNotification;
}

function hasGrantedPermission(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

/**
 * Mounted in the root layout. Opens a single shared SSE connection to
 * `/api/notifications/stream` (coordinated across tabs via Web Locks) ONLY when
 * browser notification permission is `'granted'`, so tabs without permission
 * neither consume a connection slot nor suppress macOS notifications.
 */
export function SyncNotifications() {
  const router = useRouter();
  const [permitted, setPermitted] = useState(hasGrantedPermission);

  useEffect(() => {
    const syncPermission = () => setPermitted(hasGrantedPermission());
    syncPermission();
    window.addEventListener(NOTIFICATION_PERMISSION_EVENT, syncPermission);
    return () => {
      window.removeEventListener(NOTIFICATION_PERMISSION_EVENT, syncPermission);
    };
  }, []);

  useEffect(() => {
    if (!permitted || typeof EventSource === 'undefined') return;

    const openStream = () => {
      const source = new EventSource('/api/notifications/stream');
      const onNotification = (event: Event) => {
        if (!hasGrantedPermission()) return;
        const data = (event as MessageEvent<unknown>).data;
        if (typeof data !== 'string') return;
        const item = parseNotification(data);
        if (!item) return;

        const note = new Notification(item.title, {
          body: item.body,
          tag: item.id,
        });
        note.onclick = () => {
          window.focus();
          router.push(item.href);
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
  }, [permitted, router]);

  return null;
}
