// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { NotificationSettings } from './notification-settings';

describe('NotificationSettings', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const rawBody = typeof init.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(rawBody) as { macOsNotifications: boolean };
          return {
            ok: true,
            json: () => Promise.resolve({ macOsNotifications: parsed.macOsNotifications }),
          };
        }
        return {
          ok: true,
          json: () => Promise.resolve({ macOsNotifications: false }),
        };
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('asks for browser notification permission on click', async () => {
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => 'granted');
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission,
    });

    render(<NotificationSettings />);

    const btn = await screen.findByRole('button', { name: 'Enable browser notifications' });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Browser notifications on')).toBeInTheDocument();
    });
  });

  it('loads macOS notification setting (off by default) and persists toggle', async () => {
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn(),
    });

    render(<NotificationSettings />);

    const toggle = await screen.findByRole('switch', {
      name: 'macOS notifications when no tab is open',
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).toHaveAttribute('aria-checked', 'true');
    });

    expect(fetch).toHaveBeenCalledWith(
      '/api/notifications/settings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ macOsNotifications: true }),
      })
    );
  });
});
