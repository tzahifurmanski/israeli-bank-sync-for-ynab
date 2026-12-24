// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JobState } from '@sync/sync-events';

const logMock = vi.hoisted(() => ({ logEvent: vi.fn() }));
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

function job(overrides: Partial<JobState> = {}): JobState {
  return {
    jobId: 'job-1',
    status: 'running',
    accounts: [
      {
        accountId: 'acc-1',
        name: 'Alex Checking 12-345-67890',
        provider: 'hapoalim',
        phase: 'queued',
        fetched: 0,
      },
    ],
    ...overrides,
  };
}

describe('notifications server store and dispatch', () => {
  beforeEach(() => {
    rootState.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'israeli-bank-sync-notify-'));
    __resetNotificationSubscribersForTests();
    logMock.logEvent.mockReset();
  });

  afterEach(() => {
    fs.rmSync(rootState.dir, { recursive: true, force: true });
    __resetNotificationSubscribersForTests();
  });

  it('AC-1: defaults macOS notifications to off and posts nothing when off', () => {
    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(false);

    const exec = vi.fn();
    const prev = job({ status: 'running' });
    const next = job({
      status: 'done',
      accounts: [
        {
          accountId: 'acc-1',
          name: 'Alex Checking 12-345-67890',
          provider: 'hapoalim',
          phase: 'done',
          fetched: 5,
          pending: 3,
        },
      ],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
      exec: exec as unknown as typeof import('node:child_process').execFile,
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
    fs.writeFileSync(filePath, '{not json', 'utf8');

    expect(isMacOsNotificationsEnabled(rootState.dir)).toBe(false);
    expect(logMock.logEvent).toHaveBeenCalledWith(
      'store.file_unusable',
      expect.objectContaining({ code: 'STORE_FILE_UNUSABLE' })
    );
  });

  it('posts macOS notification via osascript when enabled, on darwin, and no tab is open', async () => {
    await saveNotificationSettings(true, rootState.dir);
    const exec = vi.fn(
      (_cmd: string, _args: string[], _opts: unknown, cb?: (err: Error | null) => void) => {
        cb?.(null);
        return {} as ReturnType<typeof import('node:child_process').execFile>;
      }
    );

    const prev = job({ status: 'running' });
    const next = job({
      status: 'done',
      accounts: [
        {
          accountId: 'acc-1',
          name: 'Alex Checking 12-345-67890',
          provider: 'hapoalim',
          phase: 'done',
          fetched: 4,
          pending: 2,
        },
      ],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
      exec: exec as unknown as typeof import('node:child_process').execFile,
    });

    expect(exec).toHaveBeenCalledTimes(1);
    const call = exec.mock.calls[0];
    expect(call?.[0]).toBe('osascript');
    expect(call?.[1]).toContain('2 transactions waiting to review (Bank Hapoalim).');
    expect(call?.[1]).toContain('Sync finished');
  });

  it('does not post macOS notification on non-darwin platforms', async () => {
    await saveNotificationSettings(true, rootState.dir);
    const exec = vi.fn();

    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'linux',
      exec: exec as unknown as typeof import('node:child_process').execFile,
    });

    expect(exec).not.toHaveBeenCalled();
  });

  it('delivers to open tab subscribers instead of posting macOS notification', async () => {
    await saveNotificationSettings(true, rootState.dir);
    const exec = vi.fn();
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
      exec: exec as unknown as typeof import('node:child_process').execFile,
    });

    expect(received).toHaveLength(1);
    expect(exec).not.toHaveBeenCalled();

    unsubscribe();
    expect(hasOpenTab()).toBe(false);
  });

  it('logs notification.failed when osascript reports an error', async () => {
    await saveNotificationSettings(true, rootState.dir);
    const exec = vi.fn((_cmd, _args, _opts, cb?: (err: Error | null) => void) => {
      cb?.(new Error('osascript failed'));
      return {} as ReturnType<typeof import('node:child_process').execFile>;
    });

    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, {
      root: rootState.dir,
      platform: 'darwin',
      exec: exec as unknown as typeof import('node:child_process').execFile,
    });

    expect(logMock.logEvent).toHaveBeenCalledWith(
      'notification.failed',
      expect.objectContaining({
        code: 'MACOS_NOTIFICATION_FAILED',
        attrs: { kind: 'sync-failed' },
      })
    );
  });

  it('logs TAB_NOTIFICATION_FAILED when a tab subscriber throws', () => {
    const unsubscribe = subscribeNotifications(() => {
      throw new Error('stream closed');
    });
    const prev = job({ status: 'running' });
    const next = job({
      status: 'error',
      accounts: [{ accountId: 'acc-1', provider: 'max', phase: 'error', fetched: 0 }],
    });

    dispatchSyncNotifications(prev, next, { root: rootState.dir });

    expect(logMock.logEvent).toHaveBeenCalledWith(
      'notification.failed',
      expect.objectContaining({
        code: 'TAB_NOTIFICATION_FAILED',
        attrs: { kind: 'sync-failed' },
      })
    );
    expect(hasOpenTab()).toBe(false);
    unsubscribe();
  });
});
