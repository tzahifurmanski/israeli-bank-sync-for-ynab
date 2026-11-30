/**
 * Thin wrappers over the REAL Next.js route handlers — the
 * scenario suite drives review/import/close/dashboard exactly the way the app's
 * own client does, minus the HTTP transport: build a `Request`, call the route's
 * exported handler directly, read back `{status, body}`. Same pattern as
 * `web/src/app/api/sessions/[id]/import/route.test.ts`'s `callImport` helper.
 */
import { routeRequest } from '@/lib/test-support/route-request';
import { PATCH as patchRowRoute } from '@/app/api/sessions/[id]/transaction/[rowId]/route';
import { PATCH as bulkRoute } from '@/app/api/sessions/[id]/transaction/bulk/route';
import { POST as importRoute } from '@/app/api/sessions/[id]/import/route';
import { POST as closeRoute } from '@/app/api/sessions/[id]/close/route';
import { POST as restoreIgnoredRoute } from '@/app/api/sessions/[id]/ignored/[rowId]/restore/route';
import { GET as dashboardRoute } from '@/app/api/dashboard/route';
import { GET as sessionsRoute } from '@/app/api/sessions/route';
import { POST as syncRoute } from '@/app/api/sync/route';
import { GET as syncStatusRoute } from '@/app/api/sync/status/route';
import type { SyncSessionSummary } from '@sync/session-writer';

export interface RouteResult<T> {
  status: number;
  body: T;
}

/** Read a route's `Response`/`NextResponse` back into `{status, body}` — `body` is whatever
 *  JSON the route returned (an error shape on a non-2xx status, same as the real client sees). */
export async function read<T = unknown>(res: Response): Promise<RouteResult<T>> {
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

function jsonRequest(path: string, method: string, body?: unknown, headers?: HeadersInit): Request {
  return routeRequest(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** `PATCH /api/sessions/[id]/transaction/[rowId]` — one row edit (category, split lines,
 *  payee rename, transfer target, review status, …). */
export async function patchRow<T = unknown>(
  id: string,
  rowId: string,
  body: unknown
): Promise<RouteResult<T>> {
  const res = await patchRowRoute(
    jsonRequest(`/api/sessions/${id}/transaction/${rowId}`, 'PATCH', body),
    { params: Promise.resolve({ id, rowId }) }
  );
  return read<T>(res);
}

/** `PATCH /api/sessions/[id]/transaction/bulk` — a bulk review action, optionally scoped to
 *  `rowIds` (required for `approve-selected`/`skip-selected`). */
export async function bulk<T = unknown>(
  id: string,
  action: string,
  rowIds?: string[]
): Promise<RouteResult<T>> {
  const res = await bulkRoute(
    jsonRequest(`/api/sessions/${id}/transaction/bulk`, 'PATCH', {
      action,
      ...(rowIds !== undefined ? { rowIds } : {}),
    }),
    { params: Promise.resolve({ id }) }
  );
  return read<T>(res);
}

/** `POST /api/sessions/[id]/import`. `headers` (e.g. `{origin: 'https://evil.example'}`) lets a
 *  scenario/smoke test exercise the same-origin guard through a real route. */
export async function importSession<T = unknown>(
  id: string,
  headers?: HeadersInit
): Promise<RouteResult<T>> {
  const res = await importRoute(
    routeRequest(`/api/sessions/${id}/import`, { method: 'POST', ...(headers ? { headers } : {}) }),
    { params: Promise.resolve({ id }) }
  );
  return read<T>(res);
}

/** `POST /api/sessions/[id]/close`. */
export async function closeSession<T = unknown>(id: string): Promise<RouteResult<T>> {
  const res = await closeRoute(routeRequest(`/api/sessions/${id}/close`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });
  return read<T>(res);
}

/** `POST /api/sessions/[id]/ignored/[rowId]/restore` — Un-ignore one row. */
export async function restoreIgnored<T = unknown>(
  id: string,
  rowId: string
): Promise<RouteResult<T>> {
  const res = await restoreIgnoredRoute(
    routeRequest(`/api/sessions/${id}/ignored/${rowId}/restore`, { method: 'POST' }),
    { params: Promise.resolve({ id, rowId }) }
  );
  return read<T>(res);
}

/** `GET /api/dashboard`. */
export async function dashboard<T = unknown>(): Promise<RouteResult<T>> {
  const res = await dashboardRoute(routeRequest('/api/dashboard'));
  return read<T>(res);
}

/** `GET /api/sessions` — the summaries `/review` picks its waiting session from. */
export async function listSessions(): Promise<RouteResult<SyncSessionSummary[]>> {
  const res = await sessionsRoute(routeRequest('/api/sessions'));
  return read<SyncSessionSummary[]>(res);
}

/** `POST /api/sync` — start a real sync job over these YNAB account ids. */
export async function startSync<T = unknown>(accountIds: string[]): Promise<RouteResult<T>> {
  return read<T>(await syncRoute(jsonRequest('/api/sync', 'POST', { accountIds })));
}

/** `GET /api/sync/status?job=<id>` — the job's state, as the /sync screen polls it. */
export async function syncStatus<T = unknown>(jobId: string): Promise<RouteResult<T>> {
  return read<T>(
    syncStatusRoute(routeRequest(`/api/sync/status?job=${encodeURIComponent(jobId)}`))
  );
}
