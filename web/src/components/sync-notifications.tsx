'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import type { SyncNotification } from '@sync/notifications';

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

/**
 * Mounted in the root layout so every open app tab holds an SSE connection to
 * `/api/notifications/stream` and posts browser notifications when permitted.
 */
export function SyncNotifications() {
  const router = useRouter();

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource('/api/notifications/stream');

    const onNotification = (event: Event) => {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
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
  }, [router]);

  return null;
}
