import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';
import { isMacOsNotificationsEnabled, saveNotificationSettings } from '@/lib/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/notifications/settings
 * Returns whether macOS notifications (when no tab is open) are enabled.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/notifications/settings', () => {
    try {
      return NextResponse.json({
        macOsNotifications: isMacOsNotificationsEnabled(),
      });
    } catch (error) {
      return errorResponse(error, 'Failed to read notification settings');
    }
  });
}

/**
 * POST /api/notifications/settings  { macOsNotifications: boolean }
 * Persists whether macOS notifications (when no tab is open) are enabled.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/notifications/settings', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      if (typeof body.macOsNotifications !== 'boolean') {
        throw new ApiError(400, 'macOsNotifications (boolean) is required');
      }
      const saved = await saveNotificationSettings(body.macOsNotifications);
      return NextResponse.json({ macOsNotifications: saved.macOsNotifications });
    } catch (error) {
      return errorResponse(error, 'Failed to save notification settings');
    }
  });
}
