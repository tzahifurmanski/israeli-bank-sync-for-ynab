// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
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
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => {
      browser.permission = 'granted';
      return 'granted';
    });
    const browser = {
      permission: 'default',
      requestPermission,
    };
    vi.stubGlobal('Notification', browser);

    render(<NotificationSettings />);

    const btn = await screen.findByRole('button', { name: 'Enable browser notifications' });
    expect(requestPermission).not.toHaveBeenCalled();
    fireEvent.click(btn);

    await waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Browser notifications on')).toBeInTheDocument();
    });
  });

  it('reflects permission changes from browser settings while the dashboard is open', async () => {
    const browser = { permission: 'granted' };
    vi.stubGlobal('Notification', browser);
    const status = new EventTarget();
    vi.stubGlobal('navigator', { permissions: { query: async () => status } });

    render(<NotificationSettings />);
    await screen.findByText('Browser notifications on');
    browser.permission = 'denied';
    act(() => {
      status.dispatchEvent(new Event('change'));
    });
    expect(screen.getByText('Browser notifications blocked in browser')).toBeInTheDocument();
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
    await waitFor(() => {
      expect(toggle).toBeEnabled();
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toHaveAccessibleDescription(
      'They come from Script Editor, and clicking one does not open this app.'
    );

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

  it('keeps the switch unavailable and shows the failure with its reference when GET fails', async () => {
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'Settings store unreadable' }), {
            status: 500,
            headers: { 'content-type': 'application/json', 'x-request-id': 'req-4042' },
          })
      )
    );

    render(<NotificationSettings />);

    const toggle = await screen.findByRole('switch', {
      name: 'macOS notifications when no tab is open',
    });
    expect(toggle).toBeDisabled();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Could not load notification setting.*reference [0-9a-f]+/i);
    expect(toggle).toBeDisabled();
  });

  it('stays disabled while GET is pending and updates to true when a delayed GET resolves', async () => {
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() });
    let resolveGet!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveGet = resolve;
          })
      )
    );

    render(<NotificationSettings />);

    const toggle = await screen.findByRole('switch', {
      name: 'macOS notifications when no tab is open',
    });
    expect(toggle).toBeDisabled();

    resolveGet(
      new Response(JSON.stringify({ macOsNotifications: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(toggle).toHaveAttribute('aria-checked', 'true');
    });
  });
});
