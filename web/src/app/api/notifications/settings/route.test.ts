// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { routeRequest } from '@/lib/test-support/route-request';

const mocks = vi.hoisted(() => ({
  isMacOsNotificationsEnabled: vi.fn<() => boolean>(),
  saveNotificationSettings: vi.fn<(enabled: boolean) => Promise<{ macOsNotifications: boolean }>>(),
}));

vi.mock('@/lib/notifications', () => ({
  isMacOsNotificationsEnabled: mocks.isMacOsNotificationsEnabled,
  saveNotificationSettings: mocks.saveNotificationSettings,
}));

import { GET, POST } from './route';

describe('GET /api/notifications/settings', () => {
  beforeEach(() => {
    mocks.isMacOsNotificationsEnabled.mockReset();
    mocks.saveNotificationSettings.mockReset();
  });

  it('returns { macOsNotifications: false } by default', async () => {
    mocks.isMacOsNotificationsEnabled.mockReturnValue(false);
    const res = GET(routeRequest('/api/notifications/settings'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ macOsNotifications: false });
  });

  it('returns { macOsNotifications: true } when enabled', async () => {
    mocks.isMacOsNotificationsEnabled.mockReturnValue(true);
    const res = GET(routeRequest('/api/notifications/settings'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ macOsNotifications: true });
  });
});

describe('POST /api/notifications/settings', () => {
  beforeEach(() => {
    mocks.isMacOsNotificationsEnabled.mockReset();
    mocks.saveNotificationSettings.mockReset();
  });

  it('saves macOsNotifications boolean and returns 200', async () => {
    mocks.saveNotificationSettings.mockResolvedValue({ macOsNotifications: true });
    const res = await POST(
      routeRequest('/api/notifications/settings', {
        method: 'POST',
        body: JSON.stringify({ macOsNotifications: true }),
      })
    );
    expect(res.status).toBe(200);
    expect(mocks.saveNotificationSettings).toHaveBeenCalledWith(true);
    expect(await res.json()).toEqual({ macOsNotifications: true });
  });

  it('refuses with 400 when macOsNotifications is missing or not a boolean', async () => {
    const res = await POST(
      routeRequest('/api/notifications/settings', {
        method: 'POST',
        body: JSON.stringify({ macOsNotifications: 'yes' }),
      })
    );
    expect(res.status).toBe(400);
    expect(mocks.saveNotificationSettings).not.toHaveBeenCalled();
  });
});
