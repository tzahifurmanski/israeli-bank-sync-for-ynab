import { NextResponse } from 'next/server';
import { buildDashboardAccounts } from '@sync/dashboard-view';
import { buildSyncPlan } from '@sync/sync-plan';
import { loadAccountsConfig } from '@/lib/accounts-config';
import { inspectOptionalConfigFiles } from '@/lib/config-status';
import { listSessions } from '@/lib/session-store';
import { errorResponse } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

// The dashboard reflects the current config + sessions on disk — never cache it.
export const dynamic = 'force-dynamic';

/**
 * GET /api/dashboard
 * Joins config/accounts.json with the on-disk session summaries server-side and
 * returns the ready-to-render DashAccount[], the per-account sync `plan` (seed
 * counts for the /sync animation), plus the budget name.
 *
 * It also says what state the config is in (DECISIONS #122): `configStatus` is
 * `config/accounts.json`'s (`ok` / `missing` / `invalid`, with `configReason` for invalid),
 * and `configFiles` lists every live file's report, the optional rules and alias files
 * included. A reason names a path and what is wrong, never a value from the file.
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/dashboard', async () => {
    try {
      const [{ mappings, budgetName, status }, optional, sessions] = await Promise.all([
        loadAccountsConfig(),
        inspectOptionalConfigFiles(),
        listSessions(),
      ]);
      const accounts = buildDashboardAccounts({
        mappings,
        sessions,
        now: Date.now(),
      });
      const plan = buildSyncPlan({ mappings, sessions });
      return NextResponse.json({
        accounts,
        plan,
        budgetName,
        configStatus: status.status,
        ...(status.reason !== undefined ? { configReason: status.reason } : {}),
        configFiles: [status, ...optional],
      });
    } catch (error) {
      return errorResponse(error, 'Failed to build dashboard');
    }
  });
}
