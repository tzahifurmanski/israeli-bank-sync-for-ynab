/**
 * The wrapper every API route handler runs in (DECISIONS #170). Right after the request guard:
 *
 *     return observeRoute(request, 'POST /api/sync', async () => { … });
 *
 * It opens the request's trace (the page's own when it sent a `traceparent`), so everything the
 * handler logs or starts carries it, and writes ONE record when the handler answers:
 *   - `route.completed` for a request that changes something and worked;
 *   - `route.refused` for any 4xx and `route.failed` for any 5xx, with what `errorResponse` knew.
 * A read that worked is not recorded: the sync screen polls every second. A handler that throws
 * is answered like any unexpected failure, so it is recorded too.
 *
 * The answer names the trace in `x-trace-id`; a person finds its records with
 * `npm run logs -- trace <id>`. `route-observed-coverage.test.ts` fails for a handler that is not
 * wrapped, or whose name is not its own method and path.
 */
import type { ErrorCode } from '@sync/error-codes';
import { logEvent } from '@sync/log-file';
import { runWithTrace, traceFromHeader } from '@sync/trace-context';
import { errorResponse, failureOf } from './api-errors';

/** The response header that names the request's trace. */
export const TRACE_ID_HEADER = 'x-trace-id';

/** A handler's method and route, dynamic segments in brackets, as in the file tree. */
export type RouteName = `${'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'} /api/${string}`;

const CODE_OF_STATUS: Readonly<Record<number, ErrorCode>> = {
  404: 'REQUEST_NOT_FOUND',
  409: 'REQUEST_CONFLICT',
  428: 'REQUEST_NOTICE_PENDING',
  429: 'REQUEST_TOO_SOON',
  502: 'UPSTREAM_FAILED',
};

const codeOf = (status: number): ErrorCode =>
  CODE_OF_STATUS[status] ?? (status < 500 ? 'REQUEST_INVALID' : 'REQUEST_FAILED');

/** An id from the address comes from outside: only a short plain token is one. */
const ID = /^[\w.-]{1,128}$/;

const ID_OF_SEGMENT: Readonly<Record<string, 'sessionId' | 'accountId'>> = {
  '[id]': 'sessionId',
  '[accountId]': 'accountId',
};

/** The ids the request's address names, by the route's own segments. */
function idsOf(
  request: Request,
  route: string
): { sessionId?: string; accountId?: string; jobId?: string } {
  const { pathname, searchParams } = new URL(request.url);
  const given = pathname.split('/');
  const ids: ReturnType<typeof idsOf> = {};
  route.split('/').forEach((segment, i) => {
    const field = ID_OF_SEGMENT[segment];
    const value = given[i];
    if (field && value !== undefined && ID.test(value)) ids[field] = value;
  });
  const job = searchParams.get('job');
  if (job !== null && ID.test(job)) ids.jobId = job;
  return ids;
}

function record(request: Request, name: RouteName, response: Response, durationMs: number): void {
  const { status } = response;
  const [method = '', route = ''] = name.split(' ');
  if (status < 400 && method === 'GET') return;
  const failure = failureOf(response);
  const common = {
    ...(failure?.jobId !== undefined ? { jobId: failure.jobId } : {}),
    ...idsOf(request, route),
    durationMs,
  };
  if (status < 400) {
    logEvent('route.completed', {
      msg: `[api] ${name} answered ${status}`,
      attrs: { method, route, status },
      ...common,
    });
    return;
  }
  const attrs = { method, route, status, reason: failure?.reason };
  const code = codeOf(status);
  const cause = failure ? { error: failure.error, code } : { code };
  if (status < 500) {
    logEvent('route.refused', {
      msg: `[api] ${name} refused (${status})`,
      attrs,
      ...common,
      ...cause,
    });
    return;
  }
  logEvent('route.failed', {
    msg: `[api] ${name} failed (${status})${failure?.doing ? `: ${failure.doing}` : ''}`,
    attrs,
    ...common,
    ...cause,
  });
}

export function observeRoute(
  request: Request,
  name: RouteName,
  handler: () => Promise<Response>
): Promise<Response>;
export function observeRoute(request: Request, name: RouteName, handler: () => Response): Response;
export function observeRoute(
  request: Request,
  name: RouteName,
  handler: () => Response | Promise<Response>
): Response | Promise<Response> {
  const trace = traceFromHeader(request.headers.get('traceparent'));
  const startedAt = performance.now();
  const answer = (response: Response): Response => {
    response.headers.set(TRACE_ID_HEADER, trace.traceId);
    record(request, name, response, Math.round(performance.now() - startedAt));
    return response;
  };
  const threw = (error: unknown): Response =>
    answer(errorResponse(error, 'The request failed unexpectedly'));
  return runWithTrace(trace, () => {
    try {
      const result = handler();
      return result instanceof Promise ? result.then(answer, threw) : answer(result);
    } catch (error) {
      return threw(error);
    }
  });
}
