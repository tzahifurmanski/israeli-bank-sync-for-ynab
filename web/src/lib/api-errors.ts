import { NextResponse } from 'next/server';
import { describeError } from '@sync/redact';
import { logServer } from '@sync/log-file';
import { isPlainObject } from './sanitize-row-update';

/** An error a route may show the client verbatim: a deliberate status + message, nothing raw. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'ApiError';
  }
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

/**
 * The ONE catch-all mapper for API routes. An `ApiError` renders as-is; an ENOENT is a 404
 * only when the caller asked for one; anything else is logged server-side and rendered as
 * the generic `fallback` — the raw message may carry a path, an id from the URL, an `op://`
 * ref, or an upstream response body, none of which belong in an HTTP response.
 */
export function errorResponse(
  error: unknown,
  fallback: string,
  options: ErrorResponseOptions = {}
): NextResponse {
  if (error instanceof ApiError) {
    return NextResponse.json({ ...error.body, error: error.message }, { status: error.status });
  }
  if (
    options.notFound !== undefined &&
    error instanceof Error &&
    error.message.includes('ENOENT')
  ) {
    return NextResponse.json({ error: options.notFound }, { status: 404 });
  }
  // The raw error may carry a credential (an upstream body, a URL with a token): `logServer`
  // writes the message and stack through `redact()`, never the object, to the terminal and the
  // log file. The stack stays — it is the only diagnostic.
  logServer('error', `[api] ${fallback}`, { error });
  return NextResponse.json({ error: fallback }, { status: 500 });
}

/**
 * The ONE way a route turns a caught error into text it stores or shows per row (the import
 * route's `errors[]`): the message, redacted — never raw. A catch-all uses `errorResponse`.
 * Lives in `src/sync/redact.ts` (pure) so the credentials store and the job registry share
 * it; re-exported here so route code has one import for its error handling.
 */
export { describeError };
