// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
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
    vi.unstubAllEnvs();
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
        [
          '-l',
          'JavaScript',
          '-e',
          expect.stringContaining('userNotificationCenter:didActivateNotification:'),
          body,
          title,
        ],
        { timeout: 125000, killSignal: 'SIGKILL' },
        expect.any(Function)
      );
    }
  );

  it.each([
    [
      job({ status: 'done', accounts: [account({ phase: 'done', neu: 2 })] }),
      '/review?accounts=acc-1',
    ],
    [job({ status: 'error', kind: 'check' }), '/sync?kind=check&job=job-1'],
    [job({ accounts: [account({ phase: 'fetch', signInWaiting: true })] }), '/sync?job=job-1'],
  ] as const)('opens the local app only on activation (case %#)', async (next, href) => {
    await saveNotificationSettings(true);
    vi.stubEnv('PORT', '3141');
    exec.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, 'clicked\n'));
    dispatchSyncNotifications(job(), next, { platform: 'darwin' });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenLastCalledWith(
      '/usr/bin/open',
      [`http://localhost:3141${href}`],
      expect.any(Object),
      expect.any(Function)
    );
  });

  it.each([
    ['this banner', 1, 'clicked'],
    ['another banner', 1, 'expired'],
    ['this banner', 0, 'expired'],
  ] as const)(
    'handles activation of %s with type %i in the banner delegate',
    async (id, type, result) => {
      await saveNotificationSettings(true);
      dispatchSyncNotifications(job(), job({ status: 'error' }), { platform: 'darwin' });
      const [, , , script] = itemAt(exec.mock.calls, 0)[1];
      expect(script).toBeDefined();

      // Exercise the exact JavaScript sent to osascript against an in-memory AppKit stand-in.
      const note = {};
      const center = {
        deliverNotification() {
          activate(center, {
            identifier: { isEqualToString: (own: string) => own === id },
            activationType: type,
          });
        },
        removeDeliveredNotification: vi.fn(),
      };
      let activate: (sender: unknown, banner: unknown) => void = () => {};
      const output: unknown = runInNewContext(
        `${script}\nrun(['body', 'title'])`,
        {
          ObjC: {
            import: vi.fn(),
            registerSubclass({
              methods,
              protocols,
            }: {
              methods: Record<string, { implementation: typeof activate }>;
              protocols?: string[];
            }) {
              // What macOS 26 answers for NSUserNotificationCenterDelegate.
              if (protocols?.length) throw new Error('protocol does not exist');
              activate =
                methods['userNotificationCenter:didActivateNotification:']?.implementation ??
                activate;
            },
          },
          $: {
            NSUserNotificationCenter: { defaultUserNotificationCenter: center },
            NSUserNotification: { alloc: { init: note } },
            NSUUID: { UUID: { UUIDString: 'this banner' } },
            SyncBannerDelegate: { alloc: { init: {} } },
            NSDate: { dateWithTimeIntervalSinceNow: () => ({ timeIntervalSinceNow: 0 }) },
          },
        },
        { timeout: 1000 }
      );
      expect(output).toBe(result);
      // One nobody clicked stays in Notification Center for a person who was away.
      expect(center.removeDeliveredNotification.mock.calls).toEqual(
        result === 'clicked' ? [[note]] : []
      );
    }
  );

  it('does not open a screen when a banner expires', async () => {
    await saveNotificationSettings(true);
    exec.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, 'expired\n'));
    dispatchSyncNotifications(job(), job({ status: 'error' }), { platform: 'darwin' });
    expect(exec).toHaveBeenCalledTimes(1);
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
