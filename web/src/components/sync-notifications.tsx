'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import type { SyncNotification } from '@sync/notifications';
import { useJourneyStore } from '@/stores/journey-store';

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
          if (useJourneyStore.getState().syncRunning && !item.href.startsWith('/sync')) {
            toast('Sync in progress', {
              description: 'Finish or cancel the current sync before opening another screen.',
            });
            note.close();
            return;
          }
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
