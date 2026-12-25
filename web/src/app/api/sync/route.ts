import { NextResponse } from 'next/server';
import { startSyncJob, SyncAlreadyRunningError } from '@/lib/sync-jobs';
import { parseSyncMonths } from '@/lib/sync-months';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';
import { ymdProblem } from '@sync/calendar';
import type { DateWindow } from '@sync/sync-windows';

const MAX_SYNC_WINDOWS = 12;

function parseSyncWindows(
  raw: unknown
): { ok: true; windows: Record<string, DateWindow[]> | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, windows: undefined };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'windows must be an object mapping accountId to date windows' };
  }
  const out: Record<string, DateWindow[]> = {};
  for (const [accountId, value] of Object.entries(raw)) {
    if (!Array.isArray(value) || value.length === 0) {
      return { ok: false, error: `windows.${accountId} must be a non-empty array` };
    }
    if (value.length > MAX_SYNC_WINDOWS) {
      return {
        ok: false,
        error: `windows.${accountId} may contain at most ${MAX_SYNC_WINDOWS} entries`,
      };
    }
    const list: DateWindow[] = [];
    for (const item of value) {
      if (typeof item !== 'object' || item === null) {
        return { ok: false, error: `windows.${accountId} entries must be { start, end }` };
      }
      const { start, end } = item as { start?: unknown; end?: unknown };
      if (
        typeof start !== 'string' ||
        typeof end !== 'string' ||
        ymdProblem(start) !== null ||
        ymdProblem(end) !== null ||
        start > end
      ) {
        return {
          ok: false,
          error: `windows.${accountId} must contain valid YYYY-MM-DD { start, end } ranges`,
        };
      }
      list.push({ start, end });
    }
    const sorted = [...list].sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (prev && curr && curr.start <= prev.end) {
        return { ok: false, error: `windows.${accountId} entries must not overlap` };
      }
    }
    out[accountId] = sorted;
  }
  return { ok: true, windows: out };
}

function parsePriorSessionIds(
  raw: unknown
):
  { ok: true; priorSessionIds: Record<string, string> | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, priorSessionIds: undefined };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: 'priorSessionIds must be an object mapping accountId to sessionId',
    };
  }
  const out: Record<string, string> = {};
  for (const [accountId, value] of Object.entries(raw)) {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.includes('/') ||
      value.includes('\\') ||
      value.includes('..')
    ) {
      return { ok: false, error: `priorSessionIds.${accountId} must be a valid session id` };
    }
    out[accountId] = value;
  }
  return { ok: true, priorSessionIds: out };
}

// Spawns a child process (scripts/sync-cli.ts) — must run on the Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/sync  { accountIds: string[], months?: number }
 * Starts a real bank-sync job over the given YNAB account ids and returns its id.
 * Poll GET /api/sync/status?job=<id> for live per-account progress.
 * 409s `{ error, jobId, kind }` when a job is already running (`kind` is the running job's: 'sync' or 'check') — the real runner
 * (sync-runner.ts) ATTACHES to that jobId instead of failing, so a double-click,
 * a React Strict-Mode remount, or a second tab never puts two scrapers on the same bank.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/sync', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      const accountIds = Array.isArray(body.accountIds)
        ? body.accountIds.filter((x): x is string => typeof x === 'string')
        : [];
      if (accountIds.length === 0) {
        return refusal(400, 'accountIds (non-empty string[]) is required');
      }
      const parsed = parseSyncMonths(body.months);
      if (!parsed.ok) {
        return refusal(400, parsed.error);
      }
      const parsedWindows = parseSyncWindows(body.windows);
      if (!parsedWindows.ok) {
        return refusal(400, parsedWindows.error);
      }
      const parsedPriorSessionIds = parsePriorSessionIds(body.priorSessionIds);
      if (!parsedPriorSessionIds.ok) {
        return refusal(400, parsedPriorSessionIds.error);
      }
      // A retry of missing dates names the partly synced session it completes. The worker checks
      // the windows against that session's recorded missing dates, so no date limit is applied
      // here (it would shift at midnight under a retry of the oldest window).
      for (const accountId of Object.keys(parsedWindows.windows ?? {})) {
        if (!parsedPriorSessionIds.priorSessionIds?.[accountId]) {
          return refusal(400, `priorSessionIds.${accountId} is required with windows`);
        }
      }
      const { jobId } = await startSyncJob(accountIds, {
        months: parsed.months,
        windows: parsedWindows.windows,
        priorSessionIds: parsedPriorSessionIds.priorSessionIds,
      });
      return NextResponse.json({ jobId });
    } catch (error) {
      if (error instanceof SyncAlreadyRunningError) {
        // The runner ATTACHES to this job (sync-runner.ts) — the body must carry its id.
        // A fixed text, not the error's own message: the body is a deliberate, test-pinned shape.
        return errorResponse(
          new ApiError(
            409,
            error.kind === 'check'
              ? 'A balance check is already running'
              : 'A sync is already running',
            { jobId: error.jobId, kind: error.kind }
          ),
          'Failed to start sync'
        );
      }
      return errorResponse(error, 'Failed to start sync');
    }
  });
}
