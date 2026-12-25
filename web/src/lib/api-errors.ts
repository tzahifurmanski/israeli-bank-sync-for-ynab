import { NextResponse } from 'next/server';
import { describeError } from '@sync/redact';
import { isPlainObject } from './sanitize-row-update';

/**
 * An error a route may show the client verbatim: a deliberate status + message, nothing raw. For a
 * 5xx, `cause` is what was caught: the log keeps it, the answer never holds it.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
    options: { logAs?: string; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ApiError';
    this.logText = options.logAs ?? message;
  }

  /**
   * The text the log keeps. `logAs` gives a fixed one for a message that names something of the
   * person's budget (a category), which the log never holds (DECISIONS #125).
   */
  readonly logText: string;
}

/**
 * Parse a request body as JSON, or throw the ONE `ApiError(400, 'Invalid JSON body')` every
 * route that reads a body needs on malformed input — shared so the message and status can't
 * drift between routes.
 */
export async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ApiError(400, 'Invalid JSON body');
  }
}

/**
 * `parseJsonBody` for a route whose body must be a JSON OBJECT: a `null`, array or primitive
 * body is the same fixed 400 instead of a TypeError on the first property read. The route
 * still rebuilds its fields one by one — this only guarantees the container.
 */
export async function parseJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
  const body = await parseJsonBody(request);
  if (!isPlainObject(body)) throw new ApiError(400, 'Request body must be a JSON object');
  return body;
}

export interface ErrorResponseOptions {
  /**
   * Render a filesystem ENOENT as a 404 carrying this message. Only the session routes that
   * resolve a session id set it ("Session not found" — their store lets a missing file's
   * error through). Everywhere else an ENOENT is an ordinary failure, so a spawn or config
   * ENOENT can never masquerade as a missing session.
   */
  notFound?: string;
}

/** Why a route answered with an error, for the log. */
export interface RouteFailure {
  /** The caught value, or a refusal's text alone: a stack says nothing about one. */
  readonly error: unknown;
  /** What the route was doing, for a failure nobody expected. */
  readonly doing?: string;
  /** A refusal's machine-readable reason (`stale`), when its body carries one. */
  readonly reason?: string;
  /** The job that is in the way, when the refusal's body names one. */
  readonly jobId?: string;
}

/** On `globalThis` like the log's state: Next may bundle this module more than once. */
const FAILURES_KEY = '__ynabSyncRouteFailures';

function failures(): WeakMap<Response, RouteFailure> {
  const g = globalThis as typeof globalThis & {
    [FAILURES_KEY]?: WeakMap<Response, RouteFailure>;
  };
  g[FAILURES_KEY] ??= new WeakMap();
  return g[FAILURES_KEY];
}

/** What `errorResponse` knew about `response`, or undefined when something else made it. */
export const failureOf = (response: Response): RouteFailure | undefined => failures().get(response);

function failed(status: number, body: Record<string, unknown>, why: RouteFailure): NextResponse {
  const response = NextResponse.json(body, { status });
  failures().set(response, why);
  return response;
}

/** A deliberate refusal outside a `try`: the same answer as throwing `new ApiError(…)`. */
export const refusal = (
  status: number,
  message: string,
  body: Record<string, unknown> = {}
): NextResponse => errorResponse(new ApiError(status, message, body), message);

/**
 * The ONE catch-all mapper for API routes. An `ApiError` renders as-is; an ENOENT is a 404
 * only when the caller asked for one; anything else is rendered as the generic `fallback` — the
 * raw message may carry a path, an id from the URL, an `op://` ref, or an upstream response
 * body, none of which belong in an HTTP response.
 *
 * It logs nothing itself: it leaves the cause with the response (`failureOf`), and `observeRoute`,
 * which every handler runs in, writes the one record with the route, the status and the trace.
 * The log writes the message and stack through `redact()`, never the object.
 */
export function errorResponse(
  error: unknown,
  fallback: string,
  options: ErrorResponseOptions = {}
): NextResponse {
  if (error instanceof ApiError) {
    const reason = error.body.reason ?? error.body.errorKind;
    const { jobId } = error.body;
    return failed(
      error.status,
      { ...error.body, error: error.message },
      {
        error: error.status < 500 ? error.logText : error,
        ...(typeof reason === 'string' ? { reason } : {}),
        ...(typeof jobId === 'string' ? { jobId } : {}),
      }
    );
  }
  if (
    options.notFound !== undefined &&
    error instanceof Error &&
    error.message.includes('ENOENT')
  ) {
    // The raw error: another ENOENT (a missing program) must not pass for a missing session.
    return failed(404, { error: options.notFound }, { error });
  }
  return failed(500, { error: fallback }, { error, doing: fallback });
}

/**
 * The ONE way a route turns a caught error into text it stores or shows per row (the import
 * route's `errors[]`): the message, redacted — never raw. A catch-all uses `errorResponse`.
 * Lives in `src/sync/redact.ts` (pure) so the credentials store and the job registry share
 * it; re-exported here so route code has one import for its error handling.
 */
export { describeError };
