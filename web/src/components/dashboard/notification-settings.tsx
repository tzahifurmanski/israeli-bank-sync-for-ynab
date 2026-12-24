'use client';

import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { Button } from '@/components/ui/button';
import { NOTIFICATION_PERMISSION_EVENT } from '@/components/sync-notifications';
import { cn } from '@/lib/utils';

type BrowserPermissionState = NotificationPermission | 'unsupported';

/**
 * Quiet notification controls on the dashboard:
 * - Browser notifications (Notifications API, requested only on click).
 * - macOS notifications when no tab is open (persisted server-side, off by default).
 */
export function NotificationSettings() {
  const [permission, setPermission] = useState<BrowserPermissionState>('unsupported');
  const [macOsEnabled, setMacOsEnabled] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (typeof Notification !== 'undefined') {
      setPermission(Notification.permission);
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/notifications/settings');
        if (!res.ok) return;
        const json = (await res.json()) as { macOsNotifications?: unknown };
        if (!cancelled && typeof json.macOsNotifications === 'boolean') {
          setMacOsEnabled(json.macOsNotifications);
        }
      } catch {
        /* silent-ok: defaults to false when settings cannot load */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const requestBrowserPermission = async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const next = await Notification.requestPermission();
      setPermission(next);
      window.dispatchEvent(new Event(NOTIFICATION_PERMISSION_EVENT));
    } catch {
      /* silent-ok: browser refused or closed the permission prompt */
    }
  };

  const toggleMacOs = async () => {
    if (saving) return;
    const target = !macOsEnabled;
    setSaving(true);
    try {
      const res = await apiFetch('/api/notifications/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ macOsNotifications: target }),
      });
      if (!res.ok) {
        toast.error(failureText(res, null, 'Could not save notification setting'));
        return;
      }
      const json = (await res.json()) as { macOsNotifications: boolean };
      setMacOsEnabled(json.macOsNotifications);
    } catch {
      toast.error('Could not reach the server to save notification setting');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-surface px-4 py-3 text-xs text-text-secondary">
      <div className="flex items-center gap-2">
        <Bell className="size-4 shrink-0 text-text-muted" />
        <span className="font-semibold text-text-primary">Notifications</span>
        {permission === 'default' && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => void requestBrowserPermission()}
          >
            Enable browser notifications
          </Button>
        )}
        {permission === 'granted' && <span>Browser notifications on</span>}
        {permission === 'denied' && <span>Browser notifications blocked in browser</span>}
        {permission === 'unsupported' && <span>Browser notifications unavailable</span>}
      </div>

      <label className="flex cursor-pointer items-center gap-2.5">
        <span>macOS notifications when no tab is open</span>
        <button
          type="button"
          role="switch"
          aria-label="macOS notifications when no tab is open"
          aria-checked={macOsEnabled}
          disabled={saving}
          onClick={() => void toggleMacOs()}
          className={cn(
            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50',
            macOsEnabled ? 'bg-primary' : 'bg-surface-raised'
          )}
        >
          <span
            className={cn(
              'inline-block size-3.5 rounded-full bg-white shadow-sm transition-transform',
              macOsEnabled ? 'translate-x-4' : 'translate-x-0.5'
            )}
          />
        </button>
      </label>
    </div>
  );
}
