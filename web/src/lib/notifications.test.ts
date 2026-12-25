// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountProgress as account, itemAt, jobState as job } from '@sync/test-support';

const logMock = vi.hoisted(() => ({ logEvent: vi.fn() }));
const exec = vi.hoisted(() =>
  vi.fn(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (error: Error | null, stdout?: string) => void
    ) => {
      cb(null);
    }
  )
);
vi.mock('node:child_process', () => ({ execFile: exec }));
vi.mock('@sync/log-file', () => ({ logEvent: logMock.logEvent }));

const rootState = vi.hoisted(() => ({ dir: '' }));
vi.mock('./project-root', () => ({ getProjectRoot: () => rootState.dir }));

import {
  NOTIFICATION_SETTINGS_RELATIVE_PATH,
  __resetNotificationSubscribersForTests,
  dispatchSyncNotifications,
  hasOpenTab,
  isMacOsNotificationsEnabled,
  saveNotificationSettings,
  subscribeNotifications,
} from './notifications';

describe('notifications server store and dispatch', () => {
  beforeEach(() => {
    rootState.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'israeli-bank-sync-notify-'));
    __resetNotificationSubscribersForTests();
    logMock.logEvent.mockReset();
    exec.mockReset();
  });

  afterEach(() => {
    fs.rmSync(rootState.dir, { recursive: true, force: true });
    __resetNotificationSubscribersForTests();
  });

  it('AC-1: defaults macOS notifications to off and posts nothing when off', () => {
    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(false);

    const prev = job({ status: 'running' });
    const next = job({
      status: 'done',
      accounts: [account({ phase: 'done', fetched: 5, pending: 3 })],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
    });

    expect(exec).not.toHaveBeenCalled();
  });

  it('persists macOS notification setting via saveNotificationSettings', async () => {
    await saveNotificationSettings(true, rootState.dir);
    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(true);

    await saveNotificationSettings(false, rootState.dir);
    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(false);
  });

  it('logs store.file_unusable and defaults to false when settings file is unreadable', () => {
    const filePath = path.join(rootState.dir, NOTIFICATION_SETTINGS_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'private account details', 'utf8');

    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(false);
    expect(logMock.logEvent).toHaveBeenCalledWith(
      'store.file_unusable',
      expect.objectContaining({ code: 'STORE_FILE_UNUSABLE', error: 'unreadable' })
    );
  });

  const events = [
    {
      next: job({
        status: 'done',
        accounts: [account({ phase: 'done', fetched: 4, pending: 2 })],
      }),
      title: 'Sync finished',
      body: '2 transactions waiting to review (Bank Hapoalim).',
    },
    {
      next: job({
        status: 'done',
        accounts: [account({ phase: 'done', fetched: 4, neu: 1, pending: 2 })],
      }),
      title: 'Sync finished',
      body: '3 transactions waiting to review (Bank Hapoalim).',
    },
    {
      next: job({
        status: 'error',
        accounts: [
          account({
            provider: 'max',
            phase: 'error',
            error: { type: 'auth', message: 'Private account details' },
          }),
        ],
      }),
      title: 'Sync failed',
      body: '1 account failed (Max).',
    },
    {
      next: job({ accounts: [account({ phase: 'fetch', signInWaiting: true })] }),
      title: 'Sign-in waiting',
      body: 'Bank Hapoalim is waiting for you in the browser window.',
    },
  ];

  it.each(events)('respects explicit opt-out for $title', async ({ next }) => {
    await saveNotificationSettings(false);
    dispatchSyncNotifications(job(), next, { platform: 'darwin' });
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(events)(
    'posts only the safe body and title for $title',
    async ({ next, title, body }) => {
      await saveNotificationSettings(true);
      dispatchSyncNotifications(job(), next, { platform: 'darwin' });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith(
        '/usr/bin/osascript',
        ['-e', expect.stringContaining('display notification'), body, title],
        { timeout: 10_000, killSignal: 'SIGKILL' },
        expect.any(Function)
      );
    }
  );

  it('posts as display notification, the one kind macOS shows from a script', async () => {
    await saveNotificationSettings(true);
    dispatchSyncNotifications(job(), job({ status: 'error' }), { platform: 'darwin' });

    const args = itemAt(exec.mock.calls, 0)[1];
    // A banner posted through AppKit has osascript as its app, and macOS drops it with no error.
    expect(args.join(' ')).not.toMatch(/JavaScript|NSUserNotification/);
    // The text is an argument, never part of the script, so it cannot become AppleScript.
    expect(args.slice(0, 2)).toEqual([
      '-e',
      'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run',
    ]);
  });

  it('runs nothing but the banner itself', async () => {
    await saveNotificationSettings(true);
    exec.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, ''));
    dispatchSyncNotifications(job(), job({ status: 'error' }), { platform: 'darwin' });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(logMock.logEvent).not.toHaveBeenCalled();
  });

  it('does not post macOS notification on non-darwin platforms', async () => {
    await saveNotificationSettings(true, rootState.dir);

    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'linux',
    });

    expect(exec).not.toHaveBeenCalled();
  });

  it('delivers to open tab subscribers instead of posting macOS notification', async () => {
    await saveNotificationSettings(true, rootState.dir);
    const received: unknown[] = [];
    const unsubscribe = subscribeNotifications((n) => received.push(n));
    expect(hasOpenTab()).toBe(true);

    const prev = job({
      accounts: [{ accountId: 'acc-1', provider: 'hapoalim', phase: 'queued', fetched: 0 }],
    });
    const next = job({
      accounts: [
        {
          accountId: 'acc-1',
          provider: 'hapoalim',
          phase: 'fetch',
          fetched: 0,
          signInWaiting: true,
        },
      ],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
    });

    expect(received).toHaveLength(1);
    expect(exec).not.toHaveBeenCalled();

    unsubscribe();
    expect(hasOpenTab()).toBe(false);
  });

  it('contains a synchronous launch failure and logs no command text', async () => {
    await saveNotificationSettings(true);
    exec.mockImplementationOnce(() => {
      throw new Error('private launch details');
    });
    dispatchSyncNotifications(job(), job({ status: 'error' }), { platform: 'darwin' });
    expect(logMock.logEvent).toHaveBeenCalledWith(
      'notification.failed',
      expect.objectContaining({ code: 'MACOS_NOTIFICATION_FAILED', error: 'launch failed' })
    );
  });

  it('logs notification.failed when osascript reports an error', async () => {
    await saveNotificationSettings(true, rootState.dir);
    exec.mockImplementationOnce((_cmd, _args, _opts, cb) => {
      cb(Object.assign(new Error('private command and stderr'), { code: 1 }));
    });

    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
    });

    expect(logMock.logEvent).toHaveBeenCalledWith(
      'notification.failed',
      expect.objectContaining({
        code: 'MACOS_NOTIFICATION_FAILED',
        error: 'exit 1',
        attrs: { kind: 'sync-failed' },
      })
    );
  });

  it('only falls back for the undelivered event of a partially failed sync', async () => {
    await saveNotificationSettings(true);
    subscribeNotifications((notification) => {
      if (notification.kind === 'review-waiting') throw new Error('stream closed');
    });
    const next = job({
      status: 'done',
      accounts: [
        account({ phase: 'error' }),
        account({ accountId: 'acc-2', phase: 'done', fetched: 1, neu: 1 }),
      ],
    });
    dispatchSyncNotifications(job(), next, { platform: 'darwin' });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(
      '/usr/bin/osascript',
      expect.arrayContaining(['Sync finished']),
      expect.any(Object),
      expect.any(Function)
    );
  });

  it('falls back to macOS when the last tab stream fails', async () => {
    await saveNotificationSettings(true);
    const unsubscribe = subscribeNotifications(() => {
      throw new Error('stream closed');
    });
    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, { platform: 'darwin' });
    expect(exec).toHaveBeenCalledTimes(1);

    expect(logMock.logEvent).toHaveBeenCalledWith(
      'notification.failed',
      expect.objectContaining({
        code: 'TAB_NOTIFICATION_FAILED',
        error: 'stream write failed',
        attrs: { kind: 'sync-failed' },
      })
    );
    expect(hasOpenTab()).toBe(false);
    unsubscribe();
  });
});
