/**
 * Server-side notification settings and dispatch.
 *
 * - While at least one app tab is connected to `GET /api/notifications/stream`,
 *   notifications are pushed over SSE so the browser posts them via the
 *   Notifications API.
 * - When no tab is open, macOS notifications are posted via `osascript`
 *   (AppKit) ONLY if the user enabled the setting (off by default).
 *
 * Settings live in `data/notification-settings.json` (gitignored with `data/`).
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { logEvent } from '@sync/log-file';
import { collectSyncNotifications, type SyncNotification } from '@sync/notifications';
import type { JobState } from '@sync/sync-events';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { getProjectRoot } from './project-root';
import { isPlainObject } from './sanitize-row-update';

export const NOTIFICATION_SETTINGS_RELATIVE_PATH = path.join('data', 'notification-settings.json');

// AppleScript's display notification cannot report clicks. Use the built-in
// JavaScript bridge to AppKit and keep the delegate alive while a click can still open the app.
// Only the fixed activation result crosses back to Node. The URL stays out of the banner.
const OSASCRIPT_TIMEOUT_MS = 125_000;
const DISPLAY_NOTIFICATION_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  const center = $.NSUserNotificationCenter.defaultUserNotificationCenter;
  const note = $.NSUserNotification.alloc.init;
  note.informativeText = argv[0];
  note.title = argv[1];
  note.identifier = $.NSUUID.UUID.UUIDString;
  let clicked = false;
  // No 'protocols': macOS 26 answers "protocol does not exist" and no banner is posted.
  ObjC.registerSubclass({
    name: 'SyncBannerDelegate',
    methods: {
      'userNotificationCenter:didActivateNotification:': {
        types: ['void', ['id', 'id']],
        implementation: function(sender, activated) {
          // NSUserNotificationActivationTypeContentsClicked is 1.
          if (activated.activationType === 1 && activated.identifier.isEqualToString(note.identifier)) {
            clicked = true;
          }
        }
      }
    }
  });
  const delegate = $.SyncBannerDelegate.alloc.init;
  center.delegate = delegate;
  center.deliverNotification(note);
  const deadline = $.NSDate.dateWithTimeIntervalSinceNow(120);
  while (!clicked && deadline.timeIntervalSinceNow > 0) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));
  }
  // One nobody clicked stays in Notification Center, for a person who was away.
  if (!clicked) return 'expired';
  center.removeDeliveredNotification(note);
  return 'clicked';
}
`;

export interface NotificationSettingsRecord {
  schemaVersion: 1;
  macOsNotifications: boolean;
}

export type NotificationSubscriber = (notification: SyncNotification) => void;

const SUBSCRIBERS_KEY = '__ynabSyncNotificationSubscribers' as const;

function getSubscribers(): Set<NotificationSubscriber> {
  const g = globalThis as unknown as Record<string, Set<NotificationSubscriber> | undefined>;
  g[SUBSCRIBERS_KEY] ??= new Set<NotificationSubscriber>();
  return g[SUBSCRIBERS_KEY];
}

/** Register an active tab's SSE listener. Returns its unsubscribe function. */
export function subscribeNotifications(listener: NotificationSubscriber): () => void {
  const subscribers = getSubscribers();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/** True while at least one app tab holds an open notification stream. */
export function hasOpenTab(): boolean {
  return getSubscribers().size > 0;
}

/** Test-only: clear all active notification stream subscribers. */
export function __resetNotificationSubscribersForTests(): void {
  getSubscribers().clear();
}

function settingsPath(root: string): string {
  return path.join(root, NOTIFICATION_SETTINGS_RELATIVE_PATH);
}

/**
 * Whether macOS notifications (when no tab is open) are enabled.
 * Defaults to `false` when the file is missing, unreadable, or malformed.
 */
export function isMacOsNotificationsEnabled(root: string = getProjectRoot()): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath(root), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    logEvent('store.file_unusable', {
      msg: `[notifications] could not read ${NOTIFICATION_SETTINGS_RELATIVE_PATH}, defaulting to off`,
      // A JSON parse error can quote the settings file.
      error: 'unreadable',
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: NOTIFICATION_SETTINGS_RELATIVE_PATH, problem: 'unreadable' },
    });
    return false;
  }
  return (
    isPlainObject(parsed) &&
    parsed.schemaVersion === 1 &&
    typeof parsed.macOsNotifications === 'boolean' &&
    parsed.macOsNotifications
  );
}

/** Persist the macOS notifications setting atomically. */
export async function saveNotificationSettings(
  macOsNotifications: boolean,
  root: string = getProjectRoot()
): Promise<NotificationSettingsRecord> {
  const record: NotificationSettingsRecord = {
    schemaVersion: 1,
    macOsNotifications,
  };
  await writeJsonAtomic(settingsPath(root), record);
  return record;
}

export interface DispatchNotificationDeps {
  root?: string;
  platform?: string;
}

function postMacOsNotification(notification: SyncNotification): void {
  // execFile errors include the full command line and stderr.
  function reportFailure(reason: string): void {
    logEvent('notification.failed', {
      msg: '[notifications] macOS notification failed',
      error: reason,
      code: 'MACOS_NOTIFICATION_FAILED',
      attrs: { kind: notification.kind },
    });
  }

  try {
    execFile(
      '/usr/bin/osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        DISPLAY_NOTIFICATION_SCRIPT,
        notification.body,
        notification.title,
      ],
      { timeout: OSASCRIPT_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error) {
          reportFailure(typeof error.code === 'number' ? `exit ${error.code}` : 'command failed');
          return;
        }
        if (stdout?.trim() !== 'clicked') return;
        const port = Number(process.env.PORT ?? 3141);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return;
        try {
          execFile(
            '/usr/bin/open',
            [`http://localhost:${port}${notification.href}`],
            { timeout: 5000, killSignal: 'SIGKILL' },
            (openError) => {
              if (openError) reportFailure('open failed');
            }
          );
        } catch {
          reportFailure('open failed');
        }
      }
    );
  } catch {
    reportFailure('launch failed');
  }
}

/**
 * Emit notifications for any `JobState` transition (`previous` → `next`):
 * to connected browser tabs if any are open, or via macOS `osascript` when
 * no tab is open and the setting is enabled.
 */
export function dispatchSyncNotifications(
  previous: JobState | null,
  next: JobState,
  deps: DispatchNotificationDeps = {}
): void {
  const notifications = collectSyncNotifications(previous, next);
  if (notifications.length === 0) return;

  const subscribers = getSubscribers();
  let macOsEnabled: boolean | undefined;
  for (const notification of notifications) {
    let delivered = false;
    for (const listener of [...subscribers]) {
      try {
        listener(notification);
        delivered = true;
      } catch {
        subscribers.delete(listener);
        logEvent('notification.failed', {
          msg: '[notifications] failed to deliver to a browser tab',
          error: 'stream write failed',
          code: 'TAB_NOTIFICATION_FAILED',
          attrs: { kind: notification.kind },
        });
      }
    }
    if (delivered || (deps.platform ?? process.platform) !== 'darwin') continue;
    macOsEnabled ??= isMacOsNotificationsEnabled(deps.root);
    if (macOsEnabled) postMacOsNotification(notification);
  }
}
